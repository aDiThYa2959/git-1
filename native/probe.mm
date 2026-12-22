// First test: does the engine start, draw pages in our window, and keep running?
#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#import <JavaScriptCore/JavaScriptCore.h>
#include <dlfcn.h>
#include <string>
#include <vector>
#import "bridge.h"

static uint64_t gWindow, gTab, gProfile;
static void Call(ArdiaBridgeStatus (*fn)(uint64_t, const char *, char **), uint64_t ident, NSDictionary *args) {
  NSString *json = [[NSString alloc] initWithData:[NSJSONSerialization dataWithJSONObject:args options:0 error:nil] encoding:NSUTF8StringEncoding];
  char *out = nullptr;
  ArdiaBridgeStatus s = fn(ident, json.UTF8String, &out);
  fprintf(stderr, "OUT %s -> %d %s\n", json.UTF8String, s, out ? out : "");
  if (out) ardia_bridge_free(out);
}
static uint64_t Number(ArdiaBridgeStatus (*fn)(uint64_t, const char *, char **), uint64_t ident, NSDictionary *args) {
  NSString *json = [[NSString alloc] initWithData:[NSJSONSerialization dataWithJSONObject:args options:0 error:nil] encoding:NSUTF8StringEncoding];
  char *out = nullptr;
  fn(ident, json.UTF8String, &out);
  if (!out) return 0;
  id v = [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:out length:strlen(out)] options:0 error:nil];
  ardia_bridge_free(out);
  return [v[@"value"] isKindOfClass:NSNumber.class] ? [v[@"value"] unsignedLongLongValue] : 0;
}

static void Started() {
  fprintf(stderr, "OUT window create %d\n", ardia_bridge_window_create(100, 100, 1200, 760, &gWindow));
  void *w = nullptr, *h = nullptr;
  ardia_bridge_window_object(gWindow, 0, &w);
  ardia_bridge_window_object(gWindow, 1, &h);
  NSWindow *win = (__bridge_transfer NSWindow *)w;
  NSView *host = (__bridge_transfer NSView *)h;
  fprintf(stderr, "OUT window %s host %s frame %s content %s\n", win.className.UTF8String, host.className.UTF8String, NSStringFromRect(host.frame).UTF8String, win.contentView.className.UTF8String);
  WKWebView *side = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 260, host.bounds.size.height)];
  side.autoresizingMask = NSViewHeightSizable;
  [side loadHTMLString:@"<body style='margin:0;height:100vh;background:linear-gradient(160deg,#00ff81,#fe33ff);font:600 15px -apple-system;padding:60px 16px'>Drift sidebar (WebKit)</body>" baseURL:nil];
  [host addSubview:side];
  Call(ardia_bridge_window_call, gWindow, @{@"op" : @"setActiveProfile", @"profile" : @(gProfile)});
  gTab = Number(ardia_bridge_window_call, gWindow, @{@"op" : @"openTab", @"url" : @"https://accounts.google.com/", @"profile" : @(gProfile), @"foreground" : @YES});
  void *v = nullptr;
  ArdiaBridgeStatus s = ardia_bridge_tab_view(gTab, 0, &v);
  NSView *page = (__bridge_transfer NSView *)v;
  fprintf(stderr, "OUT tab %llu view %d %s\n", gTab, s, page.className.UTF8String);
  page.frame = NSMakeRect(260, 8, host.bounds.size.width - 268, host.bounds.size.height - 16);
  page.wantsLayer = YES;
  page.layer.cornerRadius = 10;
  page.layer.masksToBounds = YES;
  [host addSubview:page];
  Call(ardia_bridge_window_call, gWindow, @{@"op" : @"activateTab", @"tab" : @(gTab)});
  Call(ardia_bridge_tab_call, gTab, @{@"op" : @"noteShown", @"shown" : @YES});
  [win makeKeyAndOrderFront:nil];
  [NSApp activateIgnoringOtherApps:YES];
}

int main(int argc, const char **argv) {
  @autoreleasepool {
    NSString *fw = [NSBundle.mainBundle.privateFrameworksPath stringByAppendingPathComponent:@"Chromium Framework.framework/Chromium Framework"];
    if (!dlopen(fw.fileSystemRepresentation, RTLD_LAZY | RTLD_LOCAL | RTLD_FIRST)) { fprintf(stderr, "OUT dlopen failed %s\n", dlerror()); return 2; }
    char *classes = ardia_bridge_check_classes(fw.fileSystemRepresentation);
    fprintf(stderr, "OUT classes %s\n", classes);
    ArdiaBridgeHost host = {};
    host.size = sizeof host;
    host.event = [](void *, const char *json) {
      fprintf(stderr, "EVENT %.400s\n", json);
      if (strstr(json, "\"event\":\"started\"")) dispatch_async(dispatch_get_main_queue(), ^{ fprintf(stderr, "OUT load %d\n", ardia_bridge_engine_async("{\"op\":\"loadProfile\",\"directory\":\"Default\"}", 1)); });
    };
    host.decide = [](void *, const char *json) -> int32_t { return -1; };
    host.new_window = [](void *, uint64_t, const char *kind) -> uint64_t { fprintf(stderr, "NEWWINDOW %s\n", kind); return gWindow; };
    host.answer = [](void *, const char *json) -> char * { return nullptr; };
    host.release_answer = [](void *, char *a) { free(a); };
    host.complete = [](void *, uint64_t r, int32_t s, const char *json, const uint8_t *, size_t) { 
      fprintf(stderr, "COMPLETE %llu %d %s\n", r, s, json ? json : "");
      if (r == 1 && json) {
        gProfile = [[NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:json length:strlen(json)] options:0 error:nil][@"profile"] unsignedLongLongValue];
        dispatch_async(dispatch_get_main_queue(), ^{ Started(); });
      }
    };
    fprintf(stderr, "OUT install %d\n", ardia_bridge_install(&host));
    std::vector<std::string> args = {argv[0], "--no-first-run", "--no-default-browser-check", "--profile-directory=Default", "--disable-features=EnableHangWatcher,MacAppCodeSignClone"};
    for (int i = 1; i < argc; i++) args.push_back(argv[i]);
    std::vector<const char *> raw;
    for (auto &a : args) raw.push_back(a.c_str());
    int32_t code = 0;
    ArdiaBridgeStatus s = ardia_bridge_run((int32_t)raw.size(), raw.data(), &code);
    fprintf(stderr, "OUT run ended %d code %d\n", s, code);
    return code;
  }
}
