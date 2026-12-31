#if GEA_SHADER_SECTION == 0
#include <spirv_hlsl.hpp>
#define GEA_EXPORT __declspec(dllexport)
#elif GEA_SHADER_SECTION == 1
using spirv_cross::CompilerHLSL;
// HLSL packoffset is only available at the top level. Inside a struct,
// e.g. {float intensity; vec3 color;}, HLSL puts color at byte 4 while
// std140 puts it at byte 16. Use the compiler's own packing rules for
// these structs and record where glUniform must write each leaf.
class Compiler final : public CompilerHLSL {
    unordered_map<uint64_t,unsigned> originalOffsets;
    unordered_map<unsigned,unsigned> originalStrides;
    void repack(const SPIRType& t,unsigned src,unsigned dst,Remap& offsets,bool top){
        constexpr auto packing=spirv_cross::BufferPackingHLSLCbuffer;
        unsigned end=0;
        for(unsigned i=0;i<t.member_types.size();i++){
            auto id=t.member_types[i];
            auto& field=get_type(id);
            auto flags=get_member_decoration_bitset(t.self,i);
            auto size=type_to_packed_size(field,flags,packing);
            auto alignment=type_to_packed_alignment(field,flags,packing);
            if((end&15)+size>16)alignment=max(alignment,16u);
            auto key=(uint64_t(t.self)<<32)|i;
            auto from=originalOffsets.emplace(key,type_struct_member_offset(t,i)).first->second;
            auto to=top?from:((end+alignment-1)&~(alignment-1));
            end=to+size;
            if(field.basetype==SPIRType::Struct){
                if(field.array.empty())repack(field,src+from,dst+to,offsets,false);
                else {
                    if(field.array.size()!=1)throw runtime_error("Unsupported nested uniform struct array");
                    auto oldStride=originalStrides.emplace(id,type_struct_member_array_stride(t,i)).first->second;
                    auto stride=type_to_packed_array_stride(field,flags,packing);
                    for(unsigned j=0;j<field.array[0];j++)
                        repack(get_type(field.parent_type),src+from+j*oldStride,dst+to+j*stride,offsets,false);
                    set_decoration(id,spv::DecorationArrayStride,stride);
                }
            }else if(src+from!=dst+to)offsets[src+from]={dst+to,size};
            if(!top)set_member_decoration(t.self,i,spv::DecorationOffset,to);
        }
    }
public:
    using CompilerHLSL::CompilerHLSL;
    unsigned packedStride(const SPIRType& t){
        return align16(type_to_packed_size(t,{},spirv_cross::BufferPackingHLSLCbuffer));
    }
    void pack(const SPIRType& t,Remap& offsets,bool top=true){
        auto p=top?spirv_cross::BufferPackingHLSLCbufferPackOffset:spirv_cross::BufferPackingHLSLCbuffer;
        // Distinct blocks may use a shared struct type. Walk subsequent
        // blocks against the original offsets after changing any type.
        if(!originalOffsets.empty()||!buffer_is_packing_standard(t,p))repack(t,0,0,offsets,top);
    }
};
#elif GEA_SHADER_SECTION == 2
        auto options=h.get_hlsl_options();
        options.shader_model=51;
        // Integer sampling operations only exist in SM 6.7. Emit their
        // typed expressions here, then lower to integer Load in shaders.mjs
        // before passing the final SM 5.1 source to D3DCompile.
        for(auto& image:resources.sampled_images){
            auto scalar=h.get_type(h.get_type(image.base_type_id).image.type).basetype;
            if(scalar==SPIRType::Int||scalar==SPIRType::UInt)options.shader_model=67;
        }
        options.point_size_compat=options.point_coord_compat=true;
        options.flatten_matrix_vertex_input_semantics=true;
        h.set_hlsl_options(options);
#elif GEA_SHADER_SECTION == 3
            bind(u,binding);
            if(u.name==globals){
                for(auto& r:h.get_active_buffer_ranges(u.id))
                    activeDefaults.insert(h.get_member_name(u.base_type_id,r.index));
                h.pack(h.get_type(u.base_type_id),uniformOffsets);
            }else{
                if(!binding)throw runtime_error("No reflection for uniform block "+u.name);
                auto& b=blocks[binding-1];
                h.pack(h.get_type(u.base_type_id),b.remap,h.get_type(u.type_id).array.empty());
                for(int j=1;j<width(h,u);j++){
                    auto& element=blocks.at(binding-1+j);
                    element.remap=b.remap;
                    element.offset=b.offset+j*h.packedStride(h.get_type(u.base_type_id));
                }
            }
#elif GEA_SHADER_SECTION == 4
#endif
