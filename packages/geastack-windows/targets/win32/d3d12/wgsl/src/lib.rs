//! WGSL front end of the Direct3D 12 WebGPU layer.
//!
//! naga parses and validates WGSL and writes HLSL for DXC. Resources keep
//! WebGPU's numbering: `@group(g) @binding(b)` becomes `register(<class>b,
//! space g)`. naga declares samplers through a global sampler heap indexed
//! per bind group; that is rewritten to plain sampler registers here, so a
//! bind group's samplers live in its own descriptor table like every other
//! resource. `first_vertex`, `first_instance` and `num_workgroups` come from
//! root constants at `b0, space254`.
//!
//! One call, one JSON result: `{ok, messages, hlsl, entries}`.

use naga::back::hlsl;
use naga::ir::{AddressSpace, ImageClass, ImageDimension, ScalarKind, StorageAccess, TypeInner};
use naga::valid::{ValidationFlags, Validator};
use std::ffi::{c_char, CString};
use std::fmt::Write;

struct Message {
    text: String,
    line: u32,
    column: u32,
    offset: u32,
    length: u32,
}

fn escape(out: &mut String, text: &str) {
    out.push('"');
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

fn failure(messages: &[Message]) -> String {
    let mut out = String::from("{\"ok\":false,\"messages\":[");
    for (i, m) in messages.iter().enumerate() {
        if i > 0 {
            out.push(',');
        }
        out.push_str("{\"type\":\"error\",\"message\":");
        escape(&mut out, &m.text);
        let _ = write!(
            out,
            ",\"lineNum\":{},\"linePos\":{},\"offset\":{},\"length\":{}}}",
            m.line, m.column, m.offset, m.length
        );
    }
    out.push_str("]}");
    out
}

fn located(text: String, location: Option<naga::SourceLocation>) -> Message {
    let l = location.unwrap_or(naga::SourceLocation { line_number: 0, line_position: 0, offset: 0, length: 0 });
    Message { text, line: l.line_number, column: l.line_position, offset: l.offset, length: l.length }
}

fn dimension(dim: ImageDimension, arrayed: bool) -> &'static str {
    match (dim, arrayed) {
        (ImageDimension::D1, _) => "1d",
        (ImageDimension::D2, false) => "2d",
        (ImageDimension::D2, true) => "2d-array",
        (ImageDimension::D3, _) => "3d",
        (ImageDimension::Cube, false) => "cube",
        (ImageDimension::Cube, true) => "cube-array",
    }
}

fn access(a: StorageAccess) -> &'static str {
    if a.contains(StorageAccess::LOAD | StorageAccess::STORE) {
        "read-write"
    } else if a.contains(StorageAccess::STORE) {
        "write-only"
    } else {
        "read-only"
    }
}

/// Lower-cased naga format names are the WebGPU texture format names.
fn format_name(format: naga::ir::StorageFormat) -> String {
    format!("{format:?}").to_ascii_lowercase()
}

fn binding_json(out: &mut String, module: &naga::Module, var: &naga::ir::GlobalVariable, writes: bool) -> bool {
    let Some(rb) = var.binding else { return false };
    let mut ty = &module.types[var.ty].inner;
    let mut count = 0u32;
    if let TypeInner::BindingArray { base, size } = *ty {
        ty = &module.types[base].inner;
        count = match size {
            naga::ir::ArraySize::Constant(n) => n.get(),
            _ => 0,
        };
    }
    let _ = write!(out, "{{\"group\":{},\"binding\":{}", rb.group, rb.binding);
    if count > 0 {
        let _ = write!(out, ",\"count\":{count}");
    }
    match (var.space, ty) {
        (AddressSpace::Uniform, _) => out.push_str(",\"kind\":\"uniform\""),
        (AddressSpace::Storage { access: a }, _) => {
            let kind = if a.contains(StorageAccess::STORE) { "storage" } else { "read-only-storage" };
            let _ = write!(out, ",\"kind\":\"{kind}\"");
        }
        (_, TypeInner::Sampler { comparison }) => {
            out.push_str(if *comparison { ",\"kind\":\"comparison-sampler\"" } else { ",\"kind\":\"sampler\"" })
        }
        (_, TypeInner::Image { dim, arrayed, class }) => match *class {
            ImageClass::Sampled { kind, multi } => {
                let sample = match kind {
                    ScalarKind::Sint => "sint",
                    ScalarKind::Uint => "uint",
                    _ => "float",
                };
                let _ = write!(
                    out,
                    ",\"kind\":\"texture\",\"dimension\":\"{}\",\"sampleType\":\"{sample}\",\"multisampled\":{multi}",
                    dimension(*dim, *arrayed)
                );
            }
            ImageClass::Depth { multi } => {
                let _ = write!(
                    out,
                    ",\"kind\":\"texture\",\"dimension\":\"{}\",\"sampleType\":\"depth\",\"multisampled\":{multi}",
                    dimension(*dim, *arrayed)
                );
            }
            ImageClass::Storage { format, access: a } => {
                let _ = write!(
                    out,
                    ",\"kind\":\"storage-texture\",\"dimension\":\"{}\",\"format\":\"{}\",\"access\":\"{}\"",
                    dimension(*dim, *arrayed),
                    format_name(format),
                    access(a)
                );
            }
            ImageClass::External => out.push_str(",\"kind\":\"external-texture\""),
        },
        (_, TypeInner::AccelerationStructure { .. }) => out.push_str(",\"kind\":\"acceleration-structure\""),
        _ => out.push_str(",\"kind\":\"unknown\""),
    }
    let _ = write!(out, ",\"written\":{writes}}}");
    true
}

/// naga reads samplers out of a global heap through a per-group index
/// buffer. Declare each one at its own register instead.
fn plain_samplers(source: &str) -> String {
    let mut groups: Vec<(String, String)> = Vec::new();
    for line in source.lines() {
        if let Some(rest) = line.strip_prefix("StructuredBuffer<uint> ") {
            if let Some((name, tail)) = rest.split_once(" : register(t") {
                if name.contains("SamplerIndexArray") {
                    if let Some((group, _)) = tail.split_once(',') {
                        groups.push((name.to_string(), group.to_string()));
                    }
                }
            }
        }
    }
    let mut out = String::with_capacity(source.len());
    for line in source.lines() {
        let heap = line.starts_with("SamplerState nagaSamplerHeap[")
            || line.starts_with("SamplerComparisonState nagaComparisonSamplerHeap[")
            || (line.starts_with("StructuredBuffer<uint> ") && line.contains("SamplerIndexArray"));
        if heap {
            continue;
        }
        if let Some(rest) = line.strip_prefix("static const ") {
            if let Some((decl, value)) = rest.split_once(" = ") {
                let heap_ref = value.starts_with("nagaSamplerHeap[") || value.starts_with("nagaComparisonSamplerHeap[");
                if heap_ref {
                    if let Some((_, index)) = value.split_once('[') {
                        if let Some((array, register)) = index.split_once('[') {
                            let register = register.trim_end_matches("]];");
                            if let Some((_, group)) = groups.iter().find(|(n, _)| n == array) {
                                let _ = writeln!(out, "{decl} : register(s{register}, space{group});");
                                continue;
                            }
                        }
                    }
                }
            }
        }
        out.push_str(line);
        out.push('\n');
    }
    out
}

/// naga implements subgroup operations but rejects the standard `enable
/// subgroups;` directive. Drop that name from `enable` lines, padding with
/// spaces so diagnostics keep their line and column.
fn accept_subgroups(source: &str) -> std::borrow::Cow<'_, str> {
    if !source.contains("subgroups") {
        return std::borrow::Cow::Borrowed(source);
    }
    let mut out = String::with_capacity(source.len());
    for line in source.split_inclusive('\n') {
        let trimmed = line.trim_start();
        let directive = trimmed.strip_prefix("enable").filter(|r| r.starts_with(char::is_whitespace));
        let Some((names, tail)) = directive.and_then(|r| r.split_once(';')) else {
            out.push_str(line);
            continue;
        };
        let kept: Vec<&str> = names.split(',').map(str::trim).filter(|n| !n.is_empty() && *n != "subgroups").collect();
        let indent = &line[..line.len() - trimmed.len()];
        let rewritten = if kept.is_empty() { String::new() } else { format!("enable {};", kept.join(", ")) };
        let width = trimmed.len() - tail.len();
        out.push_str(indent);
        out.push_str(&format!("{rewritten:<width$}"));
        out.push_str(tail);
    }
    std::borrow::Cow::Owned(out)
}

/// naga 31's HLSL writer prints an f32 literal bare (`0.0`; i32 gets
/// `int(0)`), and HLSL types a bare `0.0` as a literal float. An intrinsic
/// whose arguments are all such literals then resolves to its double
/// overload: `fwidth(0.0)` from three's stand-in for a missing attribute
/// became `dx.op.unary.f64(83, ...)` (DerivCoarseX on a double), which DXIL
/// validation rejects. WGSL has already concretized those literals to f32
/// (naga folds most constant calls away, but not derivatives, and not every
/// math or relational function). Name each f32 literal that feeds such a
/// call as a module constant; the writer declares it `static const float`,
/// so the call sees a float. Done on the IR, before validation, so the
/// vendored naga stays untouched.
fn typed_literals(module: &mut naga::Module) -> bool {
    use naga::ir::{Expression, Function, Literal};
    use naga::{Arena, Handle};
    fn literal_like(e: &Arena<Expression>, h: Handle<Expression>) -> bool {
        match e[h] {
            Expression::Literal(_) | Expression::ZeroValue(_) | Expression::Constant(_) => true,
            Expression::Splat { value, .. } => literal_like(e, value),
            Expression::Compose { ref components, .. } => components.iter().all(|&c| literal_like(e, c)),
            _ => false,
        }
    }
    fn floats(e: &Arena<Expression>, h: Handle<Expression>, out: &mut Vec<Handle<Expression>>) {
        match e[h] {
            Expression::Literal(Literal::F32(_)) => out.push(h),
            Expression::Splat { value, .. } => floats(e, value, out),
            Expression::Compose { ref components, .. } => components.iter().for_each(|&c| floats(e, c, out)),
            _ => {}
        }
    }
    fn targets(f: &Function) -> Vec<Handle<Expression>> {
        let e = &f.expressions;
        let mut out = Vec::new();
        for (_, expr) in e.iter() {
            let args: Vec<Handle<Expression>> = match *expr {
                Expression::Derivative { expr, .. } => vec![expr],
                Expression::Relational { argument, .. } => vec![argument],
                Expression::Math { arg, arg1, arg2, arg3, .. } => [Some(arg), arg1, arg2, arg3].into_iter().flatten().collect(),
                _ => continue,
            };
            if args.iter().all(|&a| literal_like(e, a)) {
                args.iter().for_each(|&a| floats(e, a, &mut out));
            }
        }
        out
    }
    let mut found: Vec<(Option<Handle<Function>>, usize, Handle<Expression>)> = Vec::new();
    for (handle, f) in module.functions.iter() {
        found.extend(targets(f).into_iter().map(|h| (Some(handle), 0, h)));
    }
    for (index, ep) in module.entry_points.iter().enumerate() {
        found.extend(targets(&ep.function).into_iter().map(|h| (None, index, h)));
    }
    if found.is_empty() {
        return false;
    }
    let span = naga::Span::UNDEFINED;
    let ty = module.types.insert(naga::ir::Type { name: None, inner: TypeInner::Scalar(naga::ir::Scalar::F32) }, span);
    let mut named: std::collections::HashMap<u32, Handle<naga::ir::Constant>> = std::collections::HashMap::new();
    // A second pass (after overrides are applied) reuses the first pass's constants.
    for (handle, c) in module.constants.iter() {
        if let (Some(true), Expression::Literal(Literal::F32(value))) =
            (c.name.as_ref().map(|n| n.starts_with("gea_f32_")), &module.global_expressions[c.init])
        {
            named.insert(value.to_bits(), handle);
        }
    }
    for (function, index, h) in found {
        let f = match function {
            Some(handle) => &mut module.functions[handle],
            None => &mut module.entry_points[index].function,
        };
        let Expression::Literal(Literal::F32(value)) = f.expressions[h] else { continue };
        let constant = *named.entry(value.to_bits()).or_insert_with(|| {
            let init = module.global_expressions.append(Expression::Literal(Literal::F32(value)), span);
            let name = format!("gea_f32_{}", value.to_bits());
            module.constants.append(naga::ir::Constant { name: Some(name), ty, init }, span)
        });
        f.expressions[h] = Expression::Constant(constant);
    }
    true
}

/// Gives the unsuffixed numeric literals in `text` a suffix: `f` on float
/// literals when `float`, else `i` on integer literals. Hex literals and
/// literals that already have a suffix are left alone.
fn suffix_literals(text: &str, float: bool) -> String {
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len() + 8);
    let mut i = 0;
    let ident = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    while i < bytes.len() {
        let c = bytes[i];
        let starts = c.is_ascii_digit() || (c == b'.' && bytes.get(i + 1).is_some_and(u8::is_ascii_digit));
        if !starts || (i > 0 && ident(bytes[i - 1])) {
            // Copy one whole character (the text is UTF-8).
            let len = text[i..].chars().next().map_or(1, char::len_utf8);
            out.push_str(&text[i..i + len]);
            i += len;
            continue;
        }
        let begin = i;
        let hex = c == b'0' && matches!(bytes.get(i + 1), Some(b'x' | b'X'));
        let mut is_float = false;
        if hex {
            i += 2;
            while i < bytes.len() && (bytes[i].is_ascii_hexdigit() || matches!(bytes[i], b'.' | b'p' | b'P')
                || (matches!(bytes[i], b'+' | b'-') && matches!(bytes[i - 1], b'p' | b'P'))) {
                i += 1;
            }
        } else {
            while i < bytes.len() && bytes[i].is_ascii_digit() { i += 1; }
            if i < bytes.len() && bytes[i] == b'.' {
                is_float = true;
                i += 1;
                while i < bytes.len() && bytes[i].is_ascii_digit() { i += 1; }
            }
            if i < bytes.len() && matches!(bytes[i], b'e' | b'E') {
                let mut j = i + 1;
                if j < bytes.len() && matches!(bytes[j], b'+' | b'-') { j += 1; }
                if j < bytes.len() && bytes[j].is_ascii_digit() {
                    is_float = true;
                    i = j;
                    while i < bytes.len() && bytes[i].is_ascii_digit() { i += 1; }
                }
            }
        }
        out.push_str(&text[begin..i]);
        let suffixed = i < bytes.len() && matches!(bytes[i], b'f' | b'h' | b'i' | b'u');
        if !hex && !suffixed {
            if float && is_float { out.push('f'); }
            if !float && !is_float { out.push('i'); }
        }
    }
    out
}

/// naga's front end evaluates a call on abstract (literal-only) arguments
/// at compile time, and for the builtins its constant evaluator lacks
/// (mix, smoothstep, normalize, determinant, ...) it then fails to
/// concretize instead of evaluating at f32 / i32 as WGSL says. Tint accepts
/// `mix(0.0, 1.0, 0.5)`. On that error, give the float literals of the
/// failing expression the `f` suffix and parse again: the same values,
/// computed at f32 as WGSL would.
fn parse(source: &str) -> Result<(naga::Module, std::borrow::Cow<'_, str>), Message> {
    let mut text = std::borrow::Cow::Borrowed(source);
    for _ in 0..64 {
        let error = match naga::front::wgsl::parse_str(&text) {
            Ok(module) => return Ok((module, text)),
            Err(e) => e,
        };
        let report = || located(error.emit_to_string(&text), error.location(&text));
        if error.message() != "failed to convert expression to a concrete type" {
            return Err(report());
        }
        let preferred = error.notes().next().unwrap_or("");
        // Floats only: an abstract integer's concrete type often comes from
        // its use (`countOneBits(7) + u32(x)` is u32), which the note's
        // preference (i32) does not know.
        let float = preferred.contains("have f32 scalar type");
        let range = error.labels().next().and_then(|(span, _)| span.to_range());
        let (Some(mut range), true) = (range, float) else { return Err(report()) };
        // The span can be just a call's name: take in its argument list.
        let rest = text[range.end..].trim_start();
        if rest.starts_with('(') {
            let open = text.len() - rest.len();
            let mut depth = 0usize;
            for (i, c) in text[open..].char_indices() {
                match c {
                    '(' => depth += 1,
                    ')' => {
                        depth -= 1;
                        if depth == 0 {
                            range.end = open + i + 1;
                            break;
                        }
                    }
                    _ => {}
                }
            }
        }
        let rewritten = suffix_literals(&text[range.clone()], float);
        if rewritten == text[range.clone()] {
            return Err(report());
        }
        text = std::borrow::Cow::Owned(format!("{}{}{}", &text[..range.start], rewritten, &text[range.end..]));
    }
    Err(located("WGSL: too many expressions to concretize".into(), None))
}

/// When a call naga cannot evaluate at compile time (determinant, mix, ...)
/// on abstract arguments is converted to f32 by its use (`x +
/// determinant(mat2x2(1.0, ...))`), naga's front end converts the call's
/// result but leaves its arguments abstract in the function: literals of
/// AbstractFloat / AbstractInt and composes of abstract types, which
/// validation rejects. WGSL concretizes them to f32 / i32; do that here.
fn concretize(module: &mut naga::Module) -> bool {
    use naga::ir::{Expression, Literal, Scalar, Type};
    use naga::Handle;
    let concrete = |s: Scalar| match s.kind {
        ScalarKind::AbstractFloat => Some(Scalar::F32),
        ScalarKind::AbstractInt => Some(Scalar::I32),
        _ => None,
    };
    let retyped = |inner: &TypeInner| -> Option<TypeInner> {
        match *inner {
            TypeInner::Scalar(s) => concrete(s).map(TypeInner::Scalar),
            TypeInner::Vector { size, scalar } => concrete(scalar).map(|scalar| TypeInner::Vector { size, scalar }),
            TypeInner::Matrix { columns, rows, scalar } =>
                concrete(scalar).map(|scalar| TypeInner::Matrix { columns, rows, scalar }),
            _ => None,
        }
    };
    let mut map: std::collections::HashMap<Handle<Type>, Handle<Type>> = std::collections::HashMap::new();
    let abstract_types: Vec<(Handle<Type>, TypeInner)> =
        module.types.iter().filter_map(|(h, t)| retyped(&t.inner).map(|inner| (h, inner))).collect();
    for (h, inner) in abstract_types {
        map.insert(h, module.types.insert(Type { name: None, inner }, naga::Span::UNDEFINED));
    }
    let mut changed = false;
    let mut fix = |f: &mut naga::ir::Function| {
        for (_, e) in f.expressions.iter_mut() {
            match e {
                Expression::Literal(Literal::AbstractFloat(v)) => *e = Expression::Literal(Literal::F32(*v as f32)),
                Expression::Literal(Literal::AbstractInt(v)) => *e = Expression::Literal(Literal::I32(*v as i32)),
                Expression::Compose { ty, .. } | Expression::ZeroValue(ty) => match map.get(ty) {
                    Some(&c) => *ty = c,
                    None => continue,
                },
                _ => continue,
            }
            changed = true;
        }
    };
    for (_, f) in module.functions.iter_mut() {
        fix(f);
    }
    for ep in module.entry_points.iter_mut() {
        fix(&mut ep.function);
    }
    changed
}

fn translate(source: &str, shader_model: u32, constants: Option<&str>) -> String {
    let accepted = accept_subgroups(source);
    let (mut module, parsed) = match parse(&accepted) {
        Ok(result) => result,
        Err(message) => return failure(&[message]),
    };
    let source: &str = &parsed;
    // naga's HLSL writer emits SV_ClipDistance but does not list the capability.
    let capabilities = hlsl::supported_capabilities() | naga::valid::Capabilities::CLIP_DISTANCES;
    let mut validator = Validator::new(ValidationFlags::all(), capabilities);
    // Only a module naga's own front end left invalid is concretized, and
    // only kept when that makes it valid.
    if validator.validate(&module).is_err() {
        let mut fixed = module.clone();
        if concretize(&mut fixed) {
            naga::compact::compact(&mut fixed, naga::compact::KeepUnused::Yes);
            if validator.validate(&fixed).is_ok() {
                module = fixed;
            }
        }
    }
    typed_literals(&mut module);
    let info = match validator.validate(&module) {
        Ok(info) => info,
        Err(e) => return failure(&[located(e.emit_to_string(source), e.location(source))]),
    };
    if module.overrides.is_empty() {
        return emit(&module, &info, shader_model, false);
    }
    // Overrides: the module reports its reflection now and is written to
    // HLSL per pipeline, once the pipeline's constants are known.
    let Some(text) = constants else { return emit(&module, &info, shader_model, true) };
    let mut map = naga::back::PipelineConstants::default();
    for line in text.lines().filter(|l| !l.is_empty()) {
        let parsed = line.split_once('=').and_then(|(k, v)| v.parse::<f64>().ok().map(|n| (k.to_string(), n)));
        let Some((key, value)) = parsed else {
            return failure(&[located(format!("Bad pipeline constant '{line}'"), None)]);
        };
        map.insert(key, value);
    }
    match naga::back::pipeline_constants::process_overrides(&module, &info, None, &map) {
        Ok((module, info)) => {
            // Override values fold into new f32 literals.
            let mut module = module.into_owned();
            if !typed_literals(&mut module) {
                return emit(&module, &info, shader_model, false);
            }
            match validator.validate(&module) {
                Ok(info) => emit(&module, &info, shader_model, false),
                Err(e) => failure(&[located(format!("Pipeline constants: {e}"), None)]),
            }
        }
        Err(e) => failure(&[located(format!("Pipeline constants: {e}"), None)]),
    }
}

/// HLSL plus reflection; a `deferred` module reports reflection only.
fn emit(module: &naga::Module, info: &naga::valid::ModuleInfo, shader_model: u32, deferred: bool) -> String {
    let model = match shader_model {
        65.. => hlsl::ShaderModel::V6_5,
        62..=64 => hlsl::ShaderModel::V6_2,
        _ => hlsl::ShaderModel::V6_0,
    };
    let special = hlsl::BindTarget {
        space: 254,
        register: 0,
        binding_array_size: None,
        dynamic_storage_buffer_offsets_index: None,
        restrict_indexing: false,
    };
    let options = hlsl::Options {
        shader_model: model,
        special_constants_binding: Some(special),
        fake_missing_bindings: true,
        zero_initialize_workgroup_memory: true,
        ..hlsl::Options::default()
    };
    let pipeline = hlsl::PipelineOptions { entry_point: None, multisampled: false };
    let (hlsl_text, names): (String, Vec<Option<String>>) = if deferred {
        (String::new(), module.entry_points.iter().map(|ep| Some(ep.name.clone())).collect())
    } else {
        let mut text = String::new();
        let reflection = match hlsl::Writer::new(&mut text, &options, &pipeline).write(module, info, None) {
            Ok(r) => r,
            Err(e) => return failure(&[located(format!("HLSL generation failed: {e}"), None)]),
        };
        (plain_samplers(&text), reflection.entry_point_names.into_iter().map(Result::ok).collect())
    };

    let mut out = String::from("{\"ok\":true,\"messages\":[],\"deferred\":");
    out.push_str(if deferred { "true" } else { "false" });
    out.push_str(",\"hlsl\":");
    escape(&mut out, &hlsl_text);
    out.push_str(",\"entries\":[");
    let mut first = true;
    for (index, ep) in module.entry_points.iter().enumerate() {
        let Some(name) = &names[index] else { continue };
        if !first {
            out.push(',');
        }
        first = false;
        let stage = format!("{:?}", ep.stage).to_ascii_lowercase();
        out.push_str("{\"name\":");
        escape(&mut out, &ep.name);
        out.push_str(",\"hlsl\":");
        escape(&mut out, name);
        let [x, y, z] = ep.workgroup_size;
        let _ = write!(out, ",\"stage\":\"{stage}\",\"workgroupSize\":[{x},{y},{z}],\"bindings\":[");
        let uses = info.get_entry_point(index);
        let mut any = false;
        for (handle, var) in module.global_variables.iter() {
            let used = uses[handle];
            if used.is_empty() || var.binding.is_none() {
                continue;
            }
            if any {
                out.push(',');
            }
            any = binding_json(&mut out, &module, var, used.contains(naga::valid::GlobalUse::WRITE)) || any;
        }
        out.push_str("],\"inputs\":[");
        let mut locations: Vec<u32> = Vec::new();
        let collect = |binding: &Option<naga::ir::Binding>, ty: naga::Handle<naga::ir::Type>, list: &mut Vec<u32>| {
            if let Some(naga::ir::Binding::Location { location, .. }) = binding {
                list.push(*location);
            } else if binding.is_none() {
                if let TypeInner::Struct { ref members, .. } = module.types[ty].inner {
                    for m in members {
                        if let Some(naga::ir::Binding::Location { location, .. }) = m.binding {
                            list.push(location);
                        }
                    }
                }
            }
        };
        for arg in &ep.function.arguments {
            collect(&arg.binding, arg.ty, &mut locations);
        }
        for (i, l) in locations.iter().enumerate() {
            let _ = write!(out, "{}{l}", if i > 0 { "," } else { "" });
        }
        out.push_str("],\"outputs\":[");
        let mut outputs: Vec<u32> = Vec::new();
        if let Some(result) = &ep.function.result {
            collect(&result.binding, result.ty, &mut outputs);
        }
        for (i, l) in outputs.iter().enumerate() {
            let _ = write!(out, "{}{l}", if i > 0 { "," } else { "" });
        }
        out.push_str("]}");
    }
    out.push_str("]}");
    out
}

/// Translates `length` bytes of UTF-8 WGSL. Returns a JSON string to free
/// with `gea_wgsl_free`; never null, never unwinds into the caller.
#[no_mangle]
pub unsafe extern "C" fn gea_wgsl_translate(source: *const u8, length: usize, shader_model: u32) -> *mut c_char {
    let result = std::panic::catch_unwind(|| {
        let bytes = if source.is_null() { &[][..] } else { std::slice::from_raw_parts(source, length) };
        match std::str::from_utf8(bytes) {
            Ok(text) => translate(text, shader_model, None),
            Err(_) => failure(&[located("Shader source is not valid UTF-8".into(), None)]),
        }
    });
    let json = result.unwrap_or_else(|_| failure(&[located("The WGSL front end panicked".into(), None)]));
    CString::new(json.replace('\0', "")).map(CString::into_raw).unwrap_or(std::ptr::null_mut())
}

/// Like `gea_wgsl_translate` with pipeline-overridable constants applied:
/// `constants` is UTF-8 `key=value` lines, key a WGSL name or numeric id.
#[no_mangle]
pub unsafe extern "C" fn gea_wgsl_specialize(
    source: *const u8,
    length: usize,
    shader_model: u32,
    constants: *const u8,
    constants_length: usize,
) -> *mut c_char {
    let result = std::panic::catch_unwind(|| {
        let bytes = if source.is_null() { &[][..] } else { std::slice::from_raw_parts(source, length) };
        let pairs = if constants.is_null() { &[][..] } else { std::slice::from_raw_parts(constants, constants_length) };
        match (std::str::from_utf8(bytes), std::str::from_utf8(pairs)) {
            (Ok(text), Ok(pairs)) => translate(text, shader_model, Some(pairs)),
            _ => failure(&[located("Shader source is not valid UTF-8".into(), None)]),
        }
    });
    let json = result.unwrap_or_else(|_| failure(&[located("The WGSL front end panicked".into(), None)]));
    CString::new(json.replace('\0', "")).map(CString::into_raw).unwrap_or(std::ptr::null_mut())
}

#[no_mangle]
pub unsafe extern "C" fn gea_wgsl_free(text: *mut c_char) {
    if !text.is_null() {
        drop(CString::from_raw(text));
    }
}

#[no_mangle]
pub extern "C" fn gea_wgsl_version() -> *const c_char {
    concat!("naga 31.0.1, gea-wgsl ", env!("CARGO_PKG_VERSION"), "\0").as_ptr().cast()
}
