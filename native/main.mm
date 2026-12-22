// Starts the Chromium engine and connects it to Drift's logic.
#import "drift.h"
#include <dlfcn.h>
#include <objc/runtime.h>
#include <limits.h>
#include <stdlib.h>
#include <string>
#include <vector>

// ---------------------------------------------------------------- how it was started
static NSString *gDataDir, *gTestScript, *gChromium = @"159.0.0.0";
static BOOL gTest, gCheck;
@implementation Launch
+ (NSString *)dataDir { return gDataDir; }
+ (NSString *)resources { return NSBundle.mainBundle.resourcePath; }
+ (BOOL)test { return gTest; }
+ (BOOL)check { return gCheck; }
+ (NSString *)testScript { return gTestScript; }
+ (NSString *)chromium { return gChromium; }
+ (void)setChromium:(NSString *)v { gChromium = [v copy]; }
@end

// ---------------------------------------------------------------- calls to the engine
static id Parsed(const char *json) {
  if (!json) return nil;
  return [NSJSONSerialization JSONObjectWithData:[NSData dataWithBytes:json length:strlen(json)] options:NSJSONReadingFragmentsAllowed error:nil];
}
static NSString *Json(NSDictionary *d) {
  NSData *data = [NSJSONSerialization dataWithJSONObject:d options:0 error:nil];
  return data ? [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding] : @"{}";
}
static NSString *Problem(ArdiaBridgeStatus s, NSString *target, NSDictionary *args) { return [NSString stringWithFormat:@"the engine refused %@ %@ (%d)", target, args[@"op"], s]; }

id EngineCall(NSString *target, uint64_t ident, NSDictionary *args) {
  NSString *json = Json(args);
  char *out = nullptr;
  ArdiaBridgeStatus s = [target isEqual:@"tab"] ? ardia_bridge_tab_call(ident, json.UTF8String, &out)
    : [target isEqual:@"window"] ? ardia_bridge_window_call(ident, json.UTF8String, &out)
    : [target isEqual:@"profile"] ? ardia_bridge_profile_call(ident, json.UTF8String, &out)
    : ardia_bridge_engine_call(json.UTF8String, &out);
  id v = Parsed(out);
  if (out) ardia_bridge_free(out);
  // A tab that closed a moment ago is normal; anything else is worth knowing about.
  if (s != ARDIA_BRIDGE_OK) { if (s != ARDIA_BRIDGE_UNKNOWN_TAB && ![args[@"op"] isEqual:@"info"]) Log(@"%@", Problem(s, target, args)); return nil; }
  id value = [v isKindOfClass:NSDictionary.class] ? v[@"value"] : nil;
  return value == NSNull.null ? nil : value;
}
static NSMutableDictionary<NSNumber *, Done> *Pending(void) { static NSMutableDictionary *d = [NSMutableDictionary dictionary]; return d; }
void EngineStart(NSString *target, uint64_t ident, NSDictionary *args, Done done) {
  static uint64_t last = 0;
  const uint64_t request = ++last;
  Pending()[@(request)] = [done copy];
  NSString *json = Json(args);
  ArdiaBridgeStatus s = [target isEqual:@"tab"] ? ardia_bridge_tab_async(ident, json.UTF8String, request)
    : [target isEqual:@"profile"] ? ardia_bridge_profile_async(ident, json.UTF8String, request)
    : ardia_bridge_engine_async(json.UTF8String, request);
  if (s != ARDIA_BRIDGE_OK) { [Pending() removeObjectForKey:@(request)]; done(Problem(s, target, args), nil); }
}
static void Completed(void *, uint64_t request, int32_t status, const char *json, const uint8_t *bytes, size_t length) {
  Done done = Pending()[@(request)];
  [Pending() removeObjectForKey:@(request)];
  if (!done) return;
  id v = Parsed(json);
  if (status != ARDIA_COMPLETION_OK) { done([v isKindOfClass:NSDictionary.class] && v[@"error"] ? [v[@"error"] description] : @"the engine could not do that", nil); return; }
  if (length) { JSValue *o = [JSValue valueWithObject:[v isKindOfClass:NSDictionary.class] ? v : @{} inContext:Core()]; o[@"bytes"] = Bytes([NSData dataWithBytes:bytes length:length]); v = o; }
  done(nil, v);
}

// The engine's own services: cookies, history, passwords, downloads (chrome/browser/ardia).
typedef void (*ServiceReply)(void *, const char *);
typedef void (*ServiceFn)(const char *, const char *, ServiceReply, void *);
typedef void (*SinkFn)(void (*)(void *, const char *, const char *), void *);
static void *gEngine;
void ServiceCall(NSString *name, NSString *profile, NSString *json, Done done) {
  ServiceFn fn = [name hasPrefix:@"ac_"] ? (ServiceFn)dlsym(gEngine, name.UTF8String) : nullptr;
  if (!fn) return done([@"the engine has no " stringByAppendingString:name], nil);
  void *box = (void *)CFBridgingRetain([done copy]);
  fn(profile.UTF8String, json.UTF8String, [](void *box, const char *reply) {
    Done done = CFBridgingRelease(box);
    NSString *text = @(reply ?: "{}");
    id v = Parsed(reply);
    NSString *error = [v isKindOfClass:NSDictionary.class] && [v[@"error"] isKindOfClass:NSString.class] ? v[@"error"] : nil;
    done(error, error ? nil : text);
  }, box);
}

// ---------------------------------------------------------------- what the engine tells us
static NSMutableArray *gEarly; // addresses other apps sent before Drift was ready
static BOOL gReady;
static uint64_t gHome; // the main window, in the engine's numbering
static void Heard(void *, const char *json) {
  @autoreleasepool {
    NSDictionary *e = Parsed(json);
    NSString *name = e[@"event"];
    if (!name) return;
    if ([name isEqual:@"started"]) {
      dispatch_async(dispatch_get_main_queue(), ^{
        id v = EngineCall(@"engine", 0, @{ @"op" : @"chromiumVersion" });
        if ([v isKindOfClass:NSString.class]) Launch.chromium = v;
        InstallSystemOps();
        InstallWindowOps();
        InstallStreamOps();
        if (gTest) InstallTestOps();
        StartCore();
        gReady = YES;
        for (id x in gEarly) Tell(@"engine.openUrls", x);
        gEarly = nil;
      });
      return;
    }
    if ([name isEqual:@"willShutDown"]) Tell(@"app.quitting", nil);
    if ([name isEqual:@"menuCommand"] && [e[@"command"] isEqual:@"terminateRequested"]) { // ⌘Q, the Dock, logging out
      Tell(@"app.quitting", nil);
      ardia_bridge_answer_terminate(true, strtoull([e[@"arg"] description].UTF8String, NULL, 10));
      return;
    }
    if (!gReady) { if ([name isEqual:@"openUrls"]) { if (!gEarly) gEarly = [NSMutableArray array]; [gEarly addObject:e]; } return; }
    Tell([@"engine." stringByAppendingString:name], e);
  }
}
static int32_t Decided(void *, const char *json) {
  @autoreleasepool {
    NSDictionary *q = Parsed(json);
    NSString *name = q[@"question"];
    if ([name isEqual:@"listening"]) return gReady;
    if ([name isEqual:@"windowShouldClose"]) return MayCloseWindow([q[@"window"] unsignedLongLongValue]);
    if ([name isEqual:@"reservedKeyEvent"] || [name isEqual:@"reservedKey"]) return gReady && [Ask(@"reservedKey", q) boolValue];
    return -1;
  }
}
static uint64_t NewWindow(void *, uint64_t profile, const char *kind) { return gHome; }
static char *Answered(void *, const char *json) {
  @autoreleasepool {
    NSDictionary *q = Parsed(json);
    id v = gReady && q[@"question"] ? Ask(q[@"question"], q) : nil;
    if (!v) return nullptr;
    NSData *d = [NSJSONSerialization dataWithJSONObject:v options:NSJSONWritingFragmentsAllowed error:nil];
    return d ? strndup((const char *)d.bytes, d.length) : nullptr;
  }
}

@interface NSObject (DriftNotifications) // from UserNotifications, which the engine brings along
+ (id)currentNotificationCenter;
- (void)requestAuthorizationWithOptions:(NSUInteger)options completionHandler:(void (^)(BOOL granted, NSError *error))done;
@end
// The engine asks macOS for permission to send notifications as soon as it runs. Drift waits with
// that until you allow the first site to.
static BOOL gMayNotify;
static void (*gAsk)(id, SEL, NSUInteger, void (^)(BOOL, NSError *));
static void AskWhenNeeded(id center, SEL cmd, NSUInteger options, void (^done)(BOOL, NSError *)) {
  if (gMayNotify) return gAsk(center, cmd, options, done);
  if (done) dispatch_async(dispatch_get_main_queue(), ^{ done(NO, nil); });
}
static NSString *NotifyMark(void) { return [gDataDir stringByAppendingPathComponent:@"notifications-on"]; }
static void HoldNotifications(void) {
  gMayNotify = [NSFileManager.defaultManager fileExistsAtPath:NotifyMark()];
  if (gMayNotify) setenv("DRIFT_NOTIFY", "1", 1); // for the helper, see alerts.c
  Class c = NSClassFromString(@"UNUserNotificationCenter");
  Method m = c ? class_getInstanceMethod(c, @selector(requestAuthorizationWithOptions:completionHandler:)) : NULL;
  if (m) gAsk = (void (*)(id, SEL, NSUInteger, void (^)(BOOL, NSError *)))method_setImplementation(m, (IMP)AskWhenNeeded);
}
static void AllowNotifications(void) {
  if (gMayNotify) return;
  gMayNotify = YES;
  setenv("DRIFT_NOTIFY", "1", 1);
  [NSData.data writeToFile:NotifyMark() atomically:YES];
  id center = [NSClassFromString(@"UNUserNotificationCenter") performSelector:@selector(currentNotificationCenter)];
  if (center && gAsk) gAsk(center, @selector(requestAuthorizationWithOptions:completionHandler:), 7 /* badge, sound, alert */, ^(BOOL, NSError *) {});
}

// Before the engine starts for the very first time: what sites saved in Arc (or, without Arc, in the
// earlier Drift), so sites that keep you signed in that way, or keep data for offline use, still
// have it. It's copied on this Mac, and macOS shares the space until something changes.
static void BringSiteData(void) {
  NSFileManager *fm = NSFileManager.defaultManager;
  NSString *engine = [gDataDir stringByAppendingPathComponent:@"Engine"];
  if ([fm fileExistsAtPath:engine]) return;
  NSString *arc = gTest ? NSProcessInfo.processInfo.environment[@"DRIFT_TEST_ARC_DIR"] ?: @"/nowhere" : [NSHomeDirectory() stringByAppendingPathComponent:@"Library/Application Support/Arc"];
  NSData *d = [NSData dataWithContentsOfFile:[gDataDir stringByAppendingPathComponent:@"state.json"]];
  NSDictionary *state = d ? [NSJSONSerialization JSONObjectWithData:d options:0 error:nil] : nil;
  NSMutableOrderedSet<NSString *> *profiles = [NSMutableOrderedSet orderedSetWithObject:@"Default"];
  if ([state isKindOfClass:NSDictionary.class] && [state[@"spaces"] isKindOfClass:NSArray.class])
    for (NSDictionary *s in state[@"spaces"]) if ([s isKindOfClass:NSDictionary.class] && [s[@"profile"] isKindOfClass:NSString.class] && ![s[@"private"] boolValue]) [profiles addObject:s[@"profile"]];
  NSRegularExpression *odd = [NSRegularExpression regularExpressionWithPattern:@"[^a-z0-9]+" options:0 error:nil];
  for (NSString *p in profiles) {
    if ([p containsString:@"/"] || [p hasPrefix:@"."]) continue;
    NSString *low = p.lowercaseString;
    NSString *own = [p isEqual:@"Default"] ? @"drift" : [@"drift-" stringByAppendingString:[odd stringByReplacingMatchesInString:low options:0 range:NSMakeRange(0, low.length) withTemplate:@"-"]]; // as partitionFor() in main.js
    NSArray *places = @[ [NSString stringWithFormat:@"%@/User Data/%@", arc, p], [NSString stringWithFormat:@"%@/Partitions/%@", gDataDir, own] ];
    for (NSString *from in places) {
      if (![fm fileExistsAtPath:[from stringByAppendingPathComponent:@"Local Storage/leveldb"]]) continue;
      NSString *to = [engine stringByAppendingPathComponent:[p isEqual:@"Default"] ? @"Default" : own];
      [fm createDirectoryAtPath:to withIntermediateDirectories:YES attributes:nil error:nil];
      for (NSString *item in @[ @"Local Storage", @"IndexedDB" ]) {
        NSError *e = nil;
        NSString *src = [from stringByAppendingPathComponent:item];
        if ([fm fileExistsAtPath:src] && ![fm copyItemAtPath:src toPath:[to stringByAppendingPathComponent:item] error:&e]) Log(@"site data %@: %@", item, e.localizedDescription);
      }
      for (NSString *lock in @[ @"Local Storage/leveldb/LOCK" ]) [fm removeItemAtPath:[to stringByAppendingPathComponent:lock] error:nil];
      break;
    }
  }
}

@interface NSApplication (Drift)
- (void)driftQuit:(id)sender;
@end
@implementation NSApplication (Drift)
- (void)driftQuit:(id)sender { Tell(@"app.quitting", nil); [self terminate:sender]; }
@end

int main(int argc, const char **argv) {
  @autoreleasepool {
    NSMutableArray<NSString *> *extra = [NSMutableArray array];
    for (int i = 1; i < argc; i++) {
      NSString *a = @(argv[i]);
      if ([a hasPrefix:@"--drift-data="]) gDataDir = [a substringFromIndex:13];
      else if ([a hasPrefix:@"--drift-test="]) { gTest = YES; gTestScript = [a substringFromIndex:13]; }
      else if ([a isEqual:@"--drift-test"]) gTest = YES;
      else if ([a isEqual:@"--drift-check"]) { gTest = gCheck = YES; gTestScript = [NSBundle.mainBundle pathForResource:@"check" ofType:@"js"]; }
      else if (gTest) [extra addObject:a];
    }
    if (!gDataDir) gDataDir = [NSSearchPathForDirectoriesInDomains(NSApplicationSupportDirectory, NSUserDomainMask, YES).firstObject stringByAppendingPathComponent:@"Drift"];
    [NSFileManager.defaultManager createDirectoryAtPath:gDataDir withIntermediateDirectories:YES attributes:nil error:nil];
    char real[PATH_MAX]; // the engine names its profiles by their real path
    if (realpath(gDataDir.fileSystemRepresentation, real)) gDataDir = [NSFileManager.defaultManager stringWithFileSystemRepresentation:real length:strlen(real)];
    if (!gTest) { // already running: bring that one forward
      for (NSRunningApplication *r in [NSRunningApplication runningApplicationsWithBundleIdentifier:NSBundle.mainBundle.bundleIdentifier ?: @""])
        if (r.processIdentifier != getpid() && !r.terminated) { [r activateWithOptions:NSApplicationActivateAllWindows]; return 0; }
    }

    if (!gCheck) BringSiteData();

    NSString *fw = [NSBundle.mainBundle.privateFrameworksPath stringByAppendingPathComponent:@"Chromium Framework.framework/Chromium Framework"];
    void *lib = dlopen(fw.fileSystemRepresentation, RTLD_LAZY | RTLD_LOCAL | RTLD_FIRST);
    if (!lib) { Log(@"the engine is missing: %s", dlerror()); NSAlert *a = [NSAlert new]; a.messageText = @"Drift’s engine is missing"; a.informativeText = @"Run the installer again to put it back."; [a runModal]; return 2; }
    gEngine = lib;
    HoldNotifications();
    if (SinkFn sink = (SinkFn)dlsym(lib, "ac_engine_set_event_sink")) {
      static auto heard = [](void *, const char *topic, const char *json) {
        NSString *t = @(topic ?: ""), *j = @(json ?: "null");
        dispatch_async(dispatch_get_main_queue(), ^{ if (gReady) Tell(@"service", @{ @"topic" : t, @"json" : j }); });
      };
      sink(heard, nullptr);
    }

    auto o = Ops();
    auto later = AsyncOps();
    for (NSString *target in @[ @"tab", @"window", @"profile", @"engine" ]) {
      uint64_t (^ident)(NSDictionary *) = ^uint64_t(NSDictionary *d) { return [d[target] unsignedLongLongValue]; };
      // The window op's own "tab" and "profile" arguments stay: only the target's name is taken out.
      NSDictionary *(^rest)(NSDictionary *) = ^(NSDictionary *d) { NSMutableDictionary *m = [d mutableCopy]; [m removeObjectForKey:target]; return m; };
      o[target] = ^id(Args *a) { NSDictionary *d = a.all; return EngineCall(target, ident(d), rest(d)); };
      later[target] = ^(Args *a, Done done) { NSDictionary *d = a.all; EngineStart(target, ident(d), rest(d), done); };
    }
    later[@"service"] = ^(Args *a, Done done) { ServiceCall([a str:@"name"], [a str:@"profile"], [a str:@"json"], done); };
    o[@"tab.password"] = ^id(Args *a) {
      NSData *p = [[a str:@"password"] dataUsingEncoding:NSUTF8StringEncoding];
      return @(ardia_bridge_tab_password((uint64_t)[a num:@"tab"], [a str:@"action"].UTF8String, [a str:@"username"].UTF8String, (const uint8_t *)p.bytes, p.length) == ARDIA_BRIDGE_OK);
    };
    o[@"notify.allow"] = ^id(Args *a) { if (!gTest) AllowNotifications(); return @(gAsk != NULL); };
    o[@"app.home"] = ^id(Args *a) { gHome = (uint64_t)[a num:@"window"]; return nil; };

    ArdiaBridgeHost host = {};
    host.size = sizeof host;
    host.event = Heard;
    host.decide = Decided;
    host.new_window = NewWindow;
    host.answer = Answered;
    host.release_answer = [](void *, char *a) { free(a); };
    host.complete = Completed;
    if (ardia_bridge_install(&host) != ARDIA_BRIDGE_OK) { Log(@"the engine doesn't fit this version of Drift"); return 3; }
    ardia_bridge_install_app_events(true, true);
    ardia_bridge_ask_before_terminating();

    // Everything Chromium can do itself but Drift doesn't use is off: it saves work and battery.
    // (Lists as in Ardia's launch.rs, Apache-2.0.)
    NSString *off = @"EnableHangWatcher,EnableHangWatcherOnGpuProcess,MacAppCodeSignClone,DevToolsAcceptDebuggingConnections,AutofillAiWalletPrivatePasses,SettingsGlowupJourneys,AsyncLiveResize,MemoryMeasurementInFreezingPolicy,"
      "OptimizationGuideModelDownloading,OptimizationGuideOnDeviceModel,OptimizationHints,OptimizationTargetPrediction,HistoryEmbeddings,SegmentationPlatform,LensOverlay,Compose,TabOrganization,ShoppingList,BrowsingTopics,"
      "InterestGroupStorage,AttributionReportingCrossAppWeb,ScalableFrameEviction,TabHoverCardImages,PartitionAllocLargeEmptySlotSpanRing,PartitionAllocLargeThreadCacheSize,PartitionAllocAdjustSizeWhenInForeground";
    NSString *on = @"WebContentsDiscard,BrowserInitiatedAutomaticPictureInPicture,MacOcclusionForceShutoff,HoldCompositorWhileOccluded:hold_for/120s,V8ConcurrentSparkplug,V8ConcurrentSparkplugHighPriorityThreads,"
      "V8ConcurrentMaglevHighPriorityThreads,V8ConcurrentMarkingHighPriorityThreads,ImprovedStartupBestEffortDelay:StartupDelayStopOnLoadingTimedOut/true,CPUMeasurementInFreezingPolicy:freezing_visible_protection_time/0s,"
      "LazyKeyedServiceInstantiation,DeferSpellcheckInitialization,InfiniteTabsFreezing,SuppressFullscreenFromUnfocusedView";
    if (@available(macOS 15, *)) on = [on stringByAppendingString:@",UseSCContentSharingPicker"]; // the Mac's own "what do you want to share" picker
    NSMutableArray<NSString *> *args = [@[ @(argv[0]),
      [@"--user-data-dir=" stringByAppendingString:[gDataDir stringByAppendingPathComponent:@"Engine"]], @"--profile-directory=Default", @"--no-first-run", @"--no-default-browser-check",
      @"--enable-smooth-scrolling", @"--disable-stack-profiler", @"--energy-saver-fps-limit=9001", @"--disk-cache-size=536870912",
      [@"--disable-features=" stringByAppendingString:off], [@"--enable-features=" stringByAppendingString:on],
    ] mutableCopy];
    if (gTest) [args addObject:@"--use-mock-keychain"];
    if (gTest && getenv("DRIFT_OWN_MAC")) [args addObject:@"--disable-backgrounding-occluded-windows"]; // your windows may lie over the test's
    [args addObjectsFromArray:extra];
    std::vector<std::string> kept;
    for (NSString *a in args) kept.push_back(a.UTF8String);
    std::vector<const char *> raw;
    for (auto &a : kept) raw.push_back(a.c_str());
    int32_t code = 0;
    ArdiaBridgeStatus s = ardia_bridge_run((int32_t)raw.size(), raw.data(), &code);
    if (s != ARDIA_BRIDGE_OK) Log(@"the engine did not start (%d)", s);
    return code;
  }
}
