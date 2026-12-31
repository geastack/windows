// SPDX-License-Identifier: Apache-2.0
#pragma once

// The audio host includes the existing XAudio2 adapter (audio_uwp.h)
// before this mixer so the adapter continues to own the device and voices.
#include "gea_windows_audio.h"
#include <memory>
#include <utility>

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

// One persistent output per render callback.
template<GeaWindowsPull render>
inline bool gea_windows_open_stream(double rate, double threshold, double knee, double ratio, double attack, double release) {
  static GeaWindowsStereoMix output;
  return output.open(render, rate, threshold, knee, ratio, attack, release);
}
