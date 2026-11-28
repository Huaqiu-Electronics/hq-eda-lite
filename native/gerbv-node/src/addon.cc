/**
 * Node N-API 绑定：libgerbv 几何绘制 → RS-274X / Excellon。
 * 坐标单位：英寸（与 libgerbv create_* API 一致）；调用方负责 mm→inch。
 */
#include <napi.h>

extern "C" {
#include "gerbv.h"
}

#include <cstdio>
#include <string>
#include <unistd.h>

namespace {

struct ImageHandle {
  gerbv_image_t* image = nullptr;
};

void FreeImage(Napi::Env, ImageHandle* h) {
  if (h) {
    if (h->image) gerbv_destroy_image(h->image);
    delete h;
  }
}

using ImageExt = Napi::External<ImageHandle>;

ImageHandle* Unwrap(const Napi::Value& v) {
  if (!v.IsExternal()) return nullptr;
  return v.As<ImageExt>().Data();
}

Napi::Value CreateImage(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  auto* h = new ImageHandle();
  h->image = gerbv_create_image(nullptr, "hqpcb-lite");
  if (!h->image) {
    delete h;
    Napi::Error::New(env, "gerbv_create_image failed").ThrowAsJavaScriptException();
    return env.Null();
  }
  return ImageExt::New(env, h, FreeImage);
}

Napi::Value AddLine(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 6) {
    Napi::TypeError::New(env, "addLine(image,x1,y1,x2,y2,widthInch)").ThrowAsJavaScriptException();
    return env.Undefined();
  }
  auto* h = Unwrap(info[0]);
  if (!h || !h->image) {
    Napi::Error::New(env, "invalid image").ThrowAsJavaScriptException();
    return env.Undefined();
  }
  const double x1 = info[1].As<Napi::Number>().DoubleValue();
  const double y1 = info[2].As<Napi::Number>().DoubleValue();
  const double x2 = info[3].As<Napi::Number>().DoubleValue();
  const double y2 = info[4].As<Napi::Number>().DoubleValue();
  const double w = info[5].As<Napi::Number>().DoubleValue();
  gerbv_image_create_line_object(h->image, x1, y1, x2, y2, w, GERBV_APTYPE_CIRCLE);
  return env.Undefined();
}

Napi::Value AddFlashCircle(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 4) {
    Napi::TypeError::New(env, "addFlashCircle(image,x,y,diamInch)").ThrowAsJavaScriptException();
    return env.Undefined();
  }
  auto* h = Unwrap(info[0]);
  if (!h || !h->image) {
    Napi::Error::New(env, "invalid image").ThrowAsJavaScriptException();
    return env.Undefined();
  }
  const double x = info[1].As<Napi::Number>().DoubleValue();
  const double y = info[2].As<Napi::Number>().DoubleValue();
  const double d = info[3].As<Napi::Number>().DoubleValue();
  // 同点起止 → libgerbv 走 FLASH
  gerbv_image_create_line_object(h->image, x, y, x, y, d, GERBV_APTYPE_CIRCLE);
  return env.Undefined();
}

Napi::Value AddRect(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 5) {
    Napi::TypeError::New(env, "addRect(image,x,y,widthInch,heightInch)").ThrowAsJavaScriptException();
    return env.Undefined();
  }
  auto* h = Unwrap(info[0]);
  if (!h || !h->image) {
    Napi::Error::New(env, "invalid image").ThrowAsJavaScriptException();
    return env.Undefined();
  }
  const double x = info[1].As<Napi::Number>().DoubleValue();
  const double y = info[2].As<Napi::Number>().DoubleValue();
  const double w = info[3].As<Napi::Number>().DoubleValue();
  const double ht = info[4].As<Napi::Number>().DoubleValue();
  gerbv_image_create_rectangle_object(h->image, x, y, w, ht);
  return env.Undefined();
}

std::string ReadFileBytes(const char* path) {
  FILE* f = std::fopen(path, "rb");
  if (!f) return {};
  std::fseek(f, 0, SEEK_END);
  long n = std::ftell(f);
  std::fseek(f, 0, SEEK_SET);
  if (n <= 0) {
    std::fclose(f);
    return {};
  }
  std::string out(static_cast<size_t>(n), '\0');
  const size_t got = std::fread(out.data(), 1, static_cast<size_t>(n), f);
  std::fclose(f);
  out.resize(got);
  return out;
}

Napi::Value ExportRs274x(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 1) {
    Napi::TypeError::New(env, "exportRs274x(image)").ThrowAsJavaScriptException();
    return env.Null();
  }
  auto* h = Unwrap(info[0]);
  if (!h || !h->image) {
    Napi::Error::New(env, "invalid image").ThrowAsJavaScriptException();
    return env.Null();
  }
  char path[256];
  std::snprintf(path, sizeof(path), "/tmp/hqpcb-gerbv-%d.gbr", getpid());
  if (!gerbv_export_rs274x_file_from_image(path, h->image, nullptr)) {
    Napi::Error::New(env, "gerbv_export_rs274x_file_from_image failed").ThrowAsJavaScriptException();
    return env.Null();
  }
  std::string data = ReadFileBytes(path);
  std::remove(path);
  return Napi::Buffer<char>::Copy(env, data.data(), data.size());
}

Napi::Value ExportDrill(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 1) {
    Napi::TypeError::New(env, "exportDrill(image)").ThrowAsJavaScriptException();
    return env.Null();
  }
  auto* h = Unwrap(info[0]);
  if (!h || !h->image) {
    Napi::Error::New(env, "invalid image").ThrowAsJavaScriptException();
    return env.Null();
  }
  char path[256];
  std::snprintf(path, sizeof(path), "/tmp/hqpcb-gerbv-%d.drl", getpid());
  if (!gerbv_export_drill_file_from_image(path, h->image, nullptr)) {
    Napi::Error::New(env, "gerbv_export_drill_file_from_image failed").ThrowAsJavaScriptException();
    return env.Null();
  }
  std::string data = ReadFileBytes(path);
  std::remove(path);
  return Napi::Buffer<char>::Copy(env, data.data(), data.size());
}

Napi::Object Init(Napi::Env env, Napi::Object exports) {
  exports.Set("createImage", Napi::Function::New(env, CreateImage));
  exports.Set("addLine", Napi::Function::New(env, AddLine));
  exports.Set("addFlashCircle", Napi::Function::New(env, AddFlashCircle));
  exports.Set("addRect", Napi::Function::New(env, AddRect));
  exports.Set("exportRs274x", Napi::Function::New(env, ExportRs274x));
  exports.Set("exportDrill", Napi::Function::New(env, ExportDrill));
  exports.Set("backend", Napi::String::New(env, "libgerbv"));
  return exports;
}

}  // namespace

NODE_API_MODULE(gerbv_node, Init)
