#pragma once
#include <filesystem>
#include <algorithm>
#include "gea_shader_source.h"
#include "gea_ray_query.h"
#include <cstdint>
#include <cstring>
#include <string>
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#define GEA_DRIVER_NAME "d3d12"
using GeaWindow = HWND;
// wingdi.h names macros TRANSPARENT and BACKGROUND_INTENSITY; windows.h names near and far.
#undef TRANSPARENT
#undef BACKGROUND_INTENSITY
#undef near
#undef far
extern "C" void *gea_d3d12_proc(int index, const char *name);
extern "C" void *gea_d3d12_window();
extern "C" void gea_d3d12_prepare();
namespace gea::gpu {
struct DrawState {
	std::uint32_t program, mode, count, first, indexBuffer, indexType, instances;
	std::uint32_t cullFace, frontFace, depthFunc, depthMask, colorMask;
	std::uint32_t eqRGB, eqAlpha, srcRGB, dstRGB, srcAlpha, dstAlpha;
	std::int32_t x, y, w, h;
	std::uint32_t scissor;
	std::int32_t sx, sy, sw, sh;
	float offsetFactor, offsetUnits, nearZ, farZ;
	float blendColor[4];
	std::uint32_t stencilFunc, stencilRef, stencilReadMask, stencilWriteMask, failOp, depthFailOp, passOp;
	std::uint32_t alphaToCoverage;
};
static_assert(sizeof(DrawState) == 43 * 4);

struct Attribute {
	std::uint32_t bufferId, components, type, normalized, stride, offset, divisor, integer;
};

struct Driver {
	const char *(*Error)();
	int (*Init)(GeaWindow, int, int, int);
	unsigned (*RaySupport)();
	int (*Resize)(int, int);
	int (*Program)(int, const char *, const char *);
	int (*PointProgram)(int, const char *, const char *, const char *);
	int (*DeleteProgram)(int);
	int (*Buffer)(int, int, const void *);
	int (*DeleteBuffer)(int);
	int (*Draw)(const DrawState *, const Attribute *, const float *, const void *, int, const void *, int, const int *);
	int (*Flush)();
	int (*Present)();
	int (*Storage)(int, unsigned, unsigned, unsigned, unsigned, unsigned, unsigned, unsigned);
	int (*Pixels)(int, unsigned, unsigned, unsigned, unsigned, unsigned, unsigned, unsigned, unsigned, unsigned, unsigned, const unsigned char *);
	int (*TexParameter)(int, unsigned, float);
	int (*GenerateMipmaps)(int);
	int (*DeleteTexture)(int);
	int (*BindFramebuffer)(unsigned, int);
	int (*Attach)(unsigned, unsigned, int, unsigned, unsigned);
	int (*DrawBuffers)(unsigned, const unsigned *);
	int (*ReadBuffer)(unsigned);
	int (*DeleteFramebuffer)(int);
	int (*Clear)(unsigned, float, float, float, float, float, unsigned, int, int, int, int, int);
	int (*CopyTexture)(int, unsigned, int, int, unsigned, int, int, unsigned, unsigned);
	int (*ReadPixels)(int, int, unsigned, unsigned, unsigned, unsigned, unsigned, unsigned char *);
	int (*QueueRead)(unsigned, int, int, unsigned, unsigned, unsigned, unsigned, unsigned, unsigned);
	int (*ResolveRead)(unsigned, unsigned, unsigned char *);
	int (*Blit)(int, int, int, int, int, int, int, int, unsigned, unsigned);
};
template <class F>
void bind(F &slot, const char *name)
{
	void *address = gea_d3d12_proc(0, name);
	std::memcpy(&slot, &address, sizeof(slot));
}
inline std::filesystem::path resources() {
	wchar_t buffer[32768];
	const DWORD n = GetModuleFileNameW(nullptr, buffer, 32768);
	return std::filesystem::path(std::wstring(buffer, n < 32768 ? n : 0)).parent_path();
}
inline bool initialize(Driver &driver, int w, int h, const std::string &cache) {
	bind(driver.Error, "dxError");
	bind(driver.Init, "dxInit");
	bind(driver.RaySupport, "dxRaySupport");
	bind(driver.Resize, "dxResize");
	bind(driver.Program, "dxProgram");
	bind(driver.PointProgram, "dxPointProgram");
	bind(driver.DeleteProgram, "dxDeleteProgram");
	bind(driver.Buffer, "dxBuffer");
	bind(driver.DeleteBuffer, "dxDeleteBuffer");
	bind(driver.Draw, "dxDraw");
	bind(driver.Flush, "dxFlush");
	bind(driver.Present, "dxPresent");
	bind(driver.Storage, "dxStorage");
	bind(driver.Pixels, "dxPixels");
	bind(driver.TexParameter, "dxTexParameter");
	bind(driver.GenerateMipmaps, "dxGenerateMipmaps");
	bind(driver.DeleteTexture, "dxDeleteTexture");
	bind(driver.BindFramebuffer, "dxBindFramebuffer");
	bind(driver.Attach, "dxAttach");
	bind(driver.DrawBuffers, "dxDrawBuffers");
	bind(driver.ReadBuffer, "dxReadBuffer");
	bind(driver.DeleteFramebuffer, "dxDeleteFramebuffer");
	bind(driver.Clear, "dxClear");
	bind(driver.CopyTexture, "dxCopyTexture");
	bind(driver.ReadPixels, "dxReadPixels");
	bind(driver.QueueRead, "dxQueueRead");
	bind(driver.ResolveRead, "dxResolveRead");
	bind(driver.Blit, "dxBlit");
	// The DXIL baked at build time: beside the executable, else where the build wrote it.
	if (GetEnvironmentVariableW(L"GEA_D3D12_CACHE", nullptr, 0) == 0) {
		const auto beside = resources() / "shader-cache";
		std::error_code error;
		if (!std::filesystem::is_directory(beside, error) && !cache.empty()) SetEnvironmentVariableA("GEA_D3D12_CACHE", cache.c_str());
	}
	gea_d3d12_prepare();
	HWND window = static_cast<HWND>(gea_d3d12_window());
	// Request Streamline before device creation, on the same command queue
	// used by the compiled GL context. The driver handles GEA_STREAMLINE=0,
	// missing libraries and unsupported adapters in its capability report.
	constexpr int streamline = 2;
	return driver.Init(window, w, h, (window ? 0 : 1) | streamline);
}
inline bool auditing() {
		wchar_t flag[2] = {};
		return GetEnvironmentVariableW(L"GEA_D3D12_AUDIT", flag, 2) == 1 && flag[0] == L'1';
}
inline constexpr auto packExtension = ".d3d12";
inline bool configureFeedback(int program, const std::string &layout, const std::vector<int> &) {
	static int (*feedback)(int, const char *) = nullptr;
	if (!feedback) bind(feedback, "dxProgramFeedback");
	return feedback(program, layout.c_str());
}
namespace {
template <class F>
void bindShaders(F &slot, const char *name)
{
	void *address = gea_d3d12_proc(1, name);
	std::memcpy(&slot, &address, sizeof(slot));
}
// shaders.mts pointDeclarations(): D3D12 points are one pixel; a geometry stage expands them.
bool pointStages(std::string &vs, std::string &fs)
{
	const auto has = [](const std::string &s, const char *word) { return replaceWord(s, word, "\x01") != s; };
	const bool size = has(vs, "gl_PointSize"), coords = has(fs, "gl_PointCoord");
	if (!size && !coords) return false;
	const std::size_t at = afterHeader(vs);
	vs.insert(at, "out highp float geaPointSize; out highp vec2 geaPointCoord;\n");
	vs = replaceWord(vs, "gl_PointSize", "geaPointSize");
	vs = replaceWord(vs, "main", "geaPointMain", '(');
	vs += "\nvoid main(){geaPointSize=1.;geaPointCoord=vec2(.5);geaPointMain();}\n";
	if (coords) {
		fs.insert(afterHeader(fs), "in highp vec2 geaPointCoord;\n");
		fs = replaceWord(fs, "gl_PointCoord", "geaPointCoord");
	}
	return true;
}

// The body of `struct <name> { ... };` (npos: none).
bool structBody(const std::string &s, const char *name, std::size_t &begin, std::size_t &end)
{
	const std::string head = std::string("struct ") + name;
	std::size_t at = s.find(head);
	while (at != std::string::npos) {
		std::size_t k = at + head.size();
		while (k < s.size() && std::isspace(static_cast<unsigned char>(s[k]))) k++;
		if (k < s.size() && s[k] == '{') {
			begin = k + 1;
			end = s.find('}', begin);
			return end != std::string::npos;
		}
		at = s.find(head, at + 1);
	}
	return false;
}

std::vector<std::string> nonEmptyLines(const std::string &body)
{
	std::vector<std::string> out;
	std::size_t at = 0;
	while (at <= body.size()) {
		std::size_t end = body.find('\n', at);
		if (end == std::string::npos) end = body.size();
		const std::string line = body.substr(at, end - at);
		if (line.find_first_not_of(" \t\r") != std::string::npos) out.push_back(line);
		at = end + 1;
	}
	return out;
}

// ": TEXCOORDn;" of a signature line ("" when it has none).
std::string texcoord(const std::string &line)
{
	const std::size_t colon = line.rfind(':');
	if (colon == std::string::npos) return {};
	std::size_t k = colon + 1;
	while (k < line.size() && std::isspace(static_cast<unsigned char>(line[k]))) k++;
	if (line.compare(k, 8, "TEXCOORD") != 0) return {};
	std::size_t e = k + 8;
	while (e < line.size() && std::isdigit(static_cast<unsigned char>(line[e]))) e++;
	std::size_t t = e;
	while (t < line.size() && std::isspace(static_cast<unsigned char>(line[t]))) t++;
	if (t >= line.size() || line[t] != ';' || e == k + 8) return {};
	return line.substr(k, e - k);
}

// shaders.mts linkVaryings(): the pixel input signature mirrors every vertex output slot.
std::string linkVaryings(const std::string &vs, std::string ps)
{
	std::size_t ob, oe, ib, ie;
	if (!structBody(vs, "SPIRV_Cross_Output", ob, oe) || !structBody(ps, "SPIRV_Cross_Input", ib, ie)) return ps;
	const std::string input = ps.substr(ib, ie - ib);
	const std::vector<std::string> inputs = nonEmptyLines(input);
	std::vector<bool> used(inputs.size(), false);
	std::vector<std::string> signature;
	for (const std::string &line : nonEmptyLines(vs.substr(ob, oe - ob))) {
		const std::string name = texcoord(line);
		if (name.empty()) continue;
		std::size_t found = inputs.size();
		for (std::size_t i = 0; i < inputs.size(); i++) if (texcoord(inputs[i]) == name) { found = i; break; }
		if (found == inputs.size()) { signature.push_back(line); continue; }
		used[found] = true;
		signature.push_back(inputs[found]);
	}
	for (const std::string &line : inputs) if (texcoord(line).empty()) signature.push_back(line);
	for (std::size_t i = 0; i < inputs.size(); i++) {
		if (used[i] || texcoord(inputs[i]).empty()) continue;
		// An input no vertex output feeds: its field and the statement reading it go.
		const std::string &field = inputs[i];
		std::string head = field.substr(0, field.rfind(':'));
		while (!head.empty() && std::isspace(static_cast<unsigned char>(head.back()))) head.pop_back();
		if (!head.empty() && head.back() == ']') {
			const std::size_t open = head.rfind('[');
			if (open != std::string::npos) head.resize(open);
		}
		std::size_t b = head.size();
		while (b > 0 && isWordChar(head[b - 1])) b--;
		const std::string reads = "= stage_input." + head.substr(b);
		std::string out;
		std::size_t at = 0;
		while (at < ps.size()) {
			std::size_t end = ps.find('\n', at);
			if (end == std::string::npos) end = ps.size();
			const std::string line = ps.substr(at, end - at);
			const std::size_t r = line.find(reads);
			const bool drop = r != std::string::npos && (r + reads.size() >= line.size() || !isWordChar(line[r + reads.size()])) && line.find(';') != std::string::npos;
			if (!drop) out += line;
			if (end < ps.size()) out += '\n';
			at = end + 1;
		}
		ps = out;
	}
	std::string joined;
	for (std::size_t i = 0; i < signature.size(); i++) joined += (i ? "\n" : "") + signature[i];
	std::size_t b2, e2;
	if (structBody(ps, "SPIRV_Cross_Input", b2, e2)) ps.replace(b2, e2 - b2, "\n" + joined + "\n");
	return ps;
}

// shader-builtins.mts insertFields(): constants beside the default uniforms, in b0.
std::string insertFields(const std::string &source, const std::string &fields)
{
	const std::size_t at = source.find("cbuffer ");
	if (at != std::string::npos) {
		const std::size_t reg = source.find(": register(b0, space0)", at);
		const std::size_t open = reg == std::string::npos ? std::string::npos : source.find('{', reg);
		if (open != std::string::npos && source.find(';', at) > open) return source.substr(0, open + 1) + "\n" + fields + "\n" + source.substr(open + 1);
	}
	return "cbuffer GeaBuiltins : register(b0, space0) {\n" + fields + "\n};\n" + source;
}

// shaders.mts pointGeometry(): the geometry stage that expands a point to a quad.
std::string pointGeometry(const std::string &vs)
{
	std::size_t b, e;
	if (!structBody(vs, "SPIRV_Cross_Output", b, e)) return {};
	const std::size_t start = vs.rfind("struct SPIRV_Cross_Output", b);
	const std::size_t close = vs.find(';', e);
	const std::string signature = vs.substr(start, close + 1 - start);
	if (signature.find("SV_Position") == std::string::npos) return {};
	return signature + R"(
cbuffer GeaPointView : register(b1) { float2 viewportSize; };
[maxvertexcount(4)]
void main(point SPIRV_Cross_Output inputPoint[1],inout TriangleStream<SPIRV_Cross_Output> outputPoints) {
  SPIRV_Cross_Output p=inputPoint[0];
  float4 center=p.gl_Position;
  if(center.w<=0 || any(abs(center.xy)>center.w) || center.z<0 || center.z>center.w)return;
  float2 extent=center.w*clamp(p.geaPointSize,1.0,1024.0)/viewportSize;
  [unroll] for(uint j=0;j<4;j++){
    float2 uv=float2(j&1,j>>1);
    p.gl_Position.xy=center.xy+(2*uv-1)*extent;
    p.geaPointCoord=uv;
    outputPoints.Append(p);
  }
}
)";
}

// desktop/d3d12/feedback.mts capturePosition(): gl_Position as the vertex shader wrote it, before SPIRV-Cross's D3D fixups.
const char *const kFeedbackPosition = "geaFeedbackPosition";
void capturePosition(std::string &vs)
{
	vs.insert(afterHeader(vs), std::string("out highp vec4 ") + kFeedbackPosition + ";\n");
	vs = replaceWord(vs, "main", "geaFeedbackMain", '(');
	vs += std::string("\nvoid main(){geaFeedbackMain();") + kFeedbackPosition + "=gl_Position;}\n";
}
struct ShaderStages {
	int (*compile)(const char *, const char *, const char *) = nullptr;
	const char *(*text)(unsigned) = nullptr;
	bool points = false;
	bool prepare(std::string &vs, std::string &fs, bool feedback, std::string &) {
		if (feedback) capturePosition(vs);
		points = pointStages(vs, fs);
		bindShaders(compile, "geaShaderCompile");
		bindShaders(text, "geaShaderText");
		return true;
	}
	template<class Translation>
	bool finish(std::string &hv, std::string &hp, int &byteLength, bool rays, Translation &out, std::string &error) {
		if (hv.find("SV_VertexID") != std::string::npos) {
			out.firstVertexOffset = byteLength;
			hv = insertFields(hv, "    int geaFirstVertex : packoffset(c" + std::to_string(byteLength / 16) + ");");
			const std::size_t at = hv.find("gl_VertexIndex = ");
			if (at != std::string::npos) hv.replace(at, 17, "gl_VertexIndex = geaFirstVertex + ");
			byteLength += 16;
		}
		const bool positioned = replaceWord(hv, "gl_Position", "\x01") != hv;
		if (positioned && (hv.find("gl_Position.y = -gl_Position.y;") == std::string::npos ||
		                   hv.find("gl_Position.z = (gl_Position.z + gl_Position.w) * 0.5;") == std::string::npos)) {
			error = "missing vertex coordinate conversion";
			return false;
		}
		out.clipOffset = byteLength;
		hv = insertFields(hv, "    uint geaClip : packoffset(c" + std::to_string(byteLength / 16) + ");");
		hv = replaceAll(hv, "gl_Position.y = -gl_Position.y;", "if (!(geaClip & 1u)) gl_Position.y = -gl_Position.y;");
		hv = replaceAll(hv, "gl_Position.z = (gl_Position.z + gl_Position.w) * 0.5;", "if (!(geaClip & 2u)) gl_Position.z = (gl_Position.z + gl_Position.w) * 0.5;");
		byteLength += 16;
		hp = linkVaryings(hv, hp);
		if (rays && !gea::gpu::ray_query::lower(hp, error)) return false;
		out.vs = hv;
		out.ps = hp;
		out.gs = points ? pointGeometry(hv) : std::string();
		return true;
	}
};
}
}
