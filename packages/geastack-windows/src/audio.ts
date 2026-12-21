// Win32 host preambles for engines that render interleaved stereo PCM.
// The existing Gea XAudio2 host owns all voices, buffering and device callbacks.
import { createRequire } from 'node:module'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

function audioHeader(): string {
  const local = fileURLToPath(new URL('../../../../native-webgl-angle/native/audio_uwp.h', import.meta.url))
  const header = existsSync(local) ? local : createRequire(import.meta.url).resolve('@geastack/native-webgl-angle/native/audio_uwp.h')
  return '#include ' + JSON.stringify(header.replaceAll('\\', '/'))
}

export const includes = String.raw`
#ifndef NOMINMAX
#define NOMINMAX
#endif
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <windows.h>
#include <wrl/client.h>
#include <cmath>
#include <cstring>
#include <vector>
#include <algorithm>
`

export const master = String.raw`
#include <memory>
struct GeaWindowsMaster {
  double threshold = 0, knee = 0, slope = 0, attack = 0, release = 0, gain = 1;

  // Stereo-linked soft knee. Compute attack/release coefficients once at
  // device creation. A single detector preserves the graph's stereo image.
  void compress(float* data, std::size_t frames) {
    for (std::size_t i = 0; i < frames * 2; i += 2) {
      const double peak = std::max(std::abs(data[i]), std::abs(data[i + 1]));
      const double over = 20 * std::log10(std::max(peak, 1.e-12)) - threshold;
      double reduction = 0;
      if (over > knee * 0.5) reduction = slope * over;
      else if (over > -knee * 0.5 && knee > 0) {
        const double x = over + knee * 0.5;
        reduction = slope * x * x / (2 * knee);
      }
      const double target = std::pow(10.0, reduction * 0.05);
      gain = target + (gain - target) * (target < gain ? attack : release);
      data[i] *= static_cast<float>(gain);
      data[i + 1] *= static_cast<float>(gain);
    }
  }
};

using GeaWindowsPull = void (*)(float*, std::size_t);
struct GeaWindowsStereoMix {
  GeaWindowsPull render = nullptr;
  GeaWindowsMaster compressor;
  std::unique_ptr<GeaUwpAudioOutput> device;

  static void pull(void* context, std::size_t frames, float* left, float* right) {
    auto& mix = *static_cast<GeaWindowsStereoMix*>(context);
    // The device supplies planar buffers. Convert in bounded chunks without
    // allocating on its callback thread.
    float samples[480 * 2];
    while (frames) {
      const auto count = std::min<std::size_t>(480, frames);
      mix.render(samples, count);
      mix.compressor.compress(samples, count);
      for (std::size_t i = 0; i < count; ++i) {
        *left++ = samples[2 * i];
        *right++ = samples[2 * i + 1];
      }
      frames -= count;
    }
  }

  bool open(GeaWindowsPull source, double rate, double threshold, double knee, double ratio, double attack, double release) {
    if (!source || rate != 48000 || !(knee >= 0 && ratio >= 1 && attack >= 0 && release >= 0)) return false;
    if (device) return source == render;
    render = source;
    compressor.threshold = threshold;
    compressor.knee = knee;
    compressor.slope = 1 / ratio - 1;
    compressor.attack = attack > 0 ? std::exp(-1 / (rate * attack)) : 0;
    compressor.release = release > 0 ? std::exp(-1 / (rate * release)) : 0;
    auto output = std::make_unique<GeaUwpAudioOutput>();
    if (!output->start(this, pull)) return false;
    device = std::move(output);
    return true;
  }
};
`

export function stereoOutput(): string[] {
  return [includes, audioHeader(), master]
}

// Media Foundation decodes from the embedded table in memory. Keep the
// temporary interleaved samples only until the caller has copied the last
// channel, never across an asynchronous task boundary.
export const decoder = String.raw`
#include <shlwapi.h>
#include <mfapi.h>
#include <mfidl.h>
#include <mfreadwrite.h>
#pragma comment(lib, "mf.lib")
struct GeaWindowsMemoryDecoder {
  const bool ready = SUCCEEDED(MFStartup(MF_VERSION));
  HRESULT status = S_OK;
  std::vector<float> pcm;
  UINT32 channels = 0;
  ~GeaWindowsMemoryDecoder() { if (ready) MFShutdown(); }
  bool decode(const unsigned char* bytes, std::size_t length, double* info) {
    if (!ready || !bytes || !length || length > UINT32_MAX) return false;
    pcm.clear();
    using Microsoft::WRL::ComPtr;
    ComPtr<IStream> stream;
    stream.Attach(SHCreateMemStream(bytes, static_cast<UINT>(length)));
    ComPtr<IMFByteStream> media;
    ComPtr<IMFSourceReader> reader;
    if (!stream || FAILED(MFCreateMFByteStreamOnStream(stream.Get(), &media))) return false;
    const bool ogg = length >= 4 && std::memcmp(bytes, "OggS", 4) == 0;
    ComPtr<IMFAttributes> attrs;
    if (SUCCEEDED(media.As(&attrs))) {
      if (ogg) {
        attrs->SetString(MF_BYTESTREAM_CONTENT_TYPE, L"audio/ogg");
        attrs->SetString(MF_BYTESTREAM_ORIGIN_NAME, L"audio.ogg");
      }
      else if (length >= 3 && std::memcmp(bytes, "ID3", 3) == 0) attrs->SetString(MF_BYTESTREAM_CONTENT_TYPE, L"audio/mpeg");
    }
    if (ogg) {
      // Vorbis is provided by Windows Web Media Extensions. Explicitly
      // enable installed extensions when resolving the in-memory stream.
      ComPtr<IMFSourceResolver> resolver;
      ComPtr<IUnknown> object;
      ComPtr<IMFMediaSource> source;
      MF_OBJECT_TYPE kind = MF_OBJECT_INVALID;
      status = MFCreateSourceResolver(&resolver);
      if (SUCCEEDED(status)) status = resolver->CreateObjectFromByteStream(media.Get(), L"audio.ogg",
        MF_RESOLUTION_MEDIASOURCE | MF_RESOLUTION_ENABLE_STORE_PLUGINS, nullptr, &kind, &object);
      if (SUCCEEDED(status)) status = object.As(&source);
      if (SUCCEEDED(status)) status = MFCreateSourceReaderFromMediaSource(source.Get(), nullptr, &reader);
    } else status = MFCreateSourceReaderFromByteStream(media.Get(), nullptr, &reader);
    if (FAILED(status)) return false;
    constexpr DWORD audio = MF_SOURCE_READER_FIRST_AUDIO_STREAM;
    ComPtr<IMFMediaType> type;
    if (FAILED(MFCreateMediaType(&type)) ||
        FAILED(type->SetGUID(MF_MT_MAJOR_TYPE, MFMediaType_Audio)) ||
        FAILED(type->SetGUID(MF_MT_SUBTYPE, MFAudioFormat_Float)) ||
        FAILED(status = reader->SetCurrentMediaType(audio, nullptr, type.Get()))) return false;
    ComPtr<IMFMediaType> actual;
    UINT32 rate = 0;
    if (FAILED(reader->GetCurrentMediaType(audio, &actual)) ||
        FAILED(actual->GetUINT32(MF_MT_AUDIO_SAMPLES_PER_SECOND, &rate)) || !rate ||
        FAILED(actual->GetUINT32(MF_MT_AUDIO_NUM_CHANNELS, &channels)) || !channels) return false;
    for (;;) {
      DWORD flags = 0;
      ComPtr<IMFSample> sample;
      if (FAILED(status = reader->ReadSample(audio, 0, nullptr, &flags, nullptr, &sample)) ||
          (flags & (MF_SOURCE_READERF_ERROR | MF_SOURCE_READERF_CURRENTMEDIATYPECHANGED))) return false;
      if (sample) {
        ComPtr<IMFMediaBuffer> block;
        BYTE* data = nullptr;
        DWORD count = 0;
        if (FAILED(sample->ConvertToContiguousBuffer(&block)) || FAILED(block->Lock(&data, nullptr, &count))) return false;
        const auto* first = reinterpret_cast<const float*>(data);
        pcm.insert(pcm.end(), first, first + count / sizeof(float));
        block->Unlock();
      }
      if (flags & MF_SOURCE_READERF_ENDOFSTREAM) break;
    }
    if (pcm.empty() || pcm.size() % channels != 0) return false;
    info[0] = channels;
    info[1] = static_cast<double>(pcm.size() / channels);
    info[2] = rate;
    return true;
  }
  bool copy(unsigned channel, float* data, std::size_t length) {
    if (channel >= channels || length * channels != pcm.size()) return false;
    for (std::size_t i = 0; i < length; ++i) data[i] = pcm[i * channels + channel];
    if (channel + 1 == channels) std::vector<float>().swap(pcm);
    return true;
  }
};
inline GeaWindowsMemoryDecoder& gea_windows_decoder() {
  static thread_local GeaWindowsMemoryDecoder decoder;
  return decoder;
}
template<class B, class M> inline bool gea_windows_audio_decode(const B& bytes, const M& info) {
  return bytes && info && info->size() == 3 && gea_windows_decoder().decode(bytes->data(), bytes->size(), info->data());
}
template<class T> inline bool gea_windows_audio_plane(double channel, const T& samples) {
  return samples && gea_windows_decoder().copy(static_cast<unsigned>(channel), samples->data(), samples->size());
}
`