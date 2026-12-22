// Only in test mode (--drift-test): real mouse, keyboard and trackpad events, made inside the app, so
// the cloud Mac can use Drift the way a person does.
#import "drift.h"
#include <dlfcn.h>
#include <objc/runtime.h>

static NSEventModifierFlags Mods(NSString *s) {
  NSEventModifierFlags f = 0;
  if ([s containsString:@"cmd"]) f |= NSEventModifierFlagCommand;
  if ([s containsString:@"ctrl"]) f |= NSEventModifierFlagControl;
  if ([s containsString:@"alt"]) f |= NSEventModifierFlagOption;
  if ([s containsString:@"shift"]) f |= NSEventModifierFlagShift;
  return f;
}
// Someone may be using the Mac meanwhile, with Drift behind their own windows. A first click there
// normally only brings a window to the front; in a test it counts.
static void ClicksCountBehindOtherWindows(void) {
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    const char *types = method_getTypeEncoding(class_getInstanceMethod(NSView.class, @selector(acceptsFirstMouse:)));
    for (NSString *name in @[ @"RenderWidgetHostViewCocoa", @"WKWebView" ])
      if (Class c = NSClassFromString(name)) class_replaceMethod(c, @selector(acceptsFirstMouse:), imp_implementationWithBlock(^BOOL(id view, NSEvent *e) { return YES; }), types);
  });
}
// On your own Mac the test keeps out of your way: your pointer goes through its windows to whatever
// lies under them, so you can't hit it by accident, and it can't get in between. And its pages go on
// as if they were in sight when your own windows cover them (the engine is told in main.mm).
static void HandsOff(void) {
  if (!getenv("DRIFT_OWN_MAC")) return;
  for (NSWindow *w in NSApp.windows) {
    w.ignoresMouseEvents = YES;
    NSMutableArray *todo = [NSMutableArray arrayWithObjects:w.contentView, nil];
    while (todo.count) {
      NSView *v = todo.lastObject;
      [todo removeLastObject];
      [todo addObjectsFromArray:v.subviews];
      SEL s = NSSelectorFromString(@"_setWindowOcclusionDetectionEnabled:");
      if ([v isKindOfClass:WKWebView.class] && [v respondsToSelector:s]) { void (*f)(id, SEL, BOOL) = (void (*)(id, SEL, BOOL))[v methodForSelector:s]; f(v, s, NO); }
    }
  }
}
static NSPoint At(DriftWindow *w, Args *a) { return [w.root convertPoint:NSMakePoint([a num:@"x"], [a num:@"y"]) toView:nil]; }

void InstallTestOps(void) {
  auto o = Ops();
  o[@"test.click"] = ^id(Args *a) {
    ClicksCountBehindOtherWindows();
    HandsOff();
    DriftWindow *w = WindowWithId((uint64_t)[a num:@"win"]);
    NSPoint p = At(w, a);
    NSEventModifierFlags f = Mods([a str:@"mods"]);
    BOOL right = [a flag:@"right"];
    static NSInteger n = 0; n++;
    NSTimeInterval t = NSProcessInfo.processInfo.systemUptime;
    NSEventType types[] = { NSEventTypeMouseMoved, right ? NSEventTypeRightMouseDown : NSEventTypeLeftMouseDown, right ? NSEventTypeRightMouseUp : NSEventTypeLeftMouseUp };
    for (NSEventType y : types) {
      NSEvent *e = [NSEvent mouseEventWithType:y location:p modifierFlags:f timestamp:t += 0.02 windowNumber:w.window.windowNumber context:nil eventNumber:n clickCount:y == NSEventTypeMouseMoved ? 0 : MAX(1, (NSInteger)[a num:@"clicks"]) pressure:y == NSEventTypeLeftMouseDown];
      [NSApp postEvent:e atStart:NO];
    }
    return nil;
  };
  o[@"test.key"] = ^id(Args *a) {
    DriftWindow *w = WindowWithId((uint64_t)[a num:@"win"]);
    HandsOff();
    NSInteger to = w.window.windowNumber;
    if ([a flag:@"front"]) { // whichever has the keyboard, or would have it if Drift were in front
      NSWindow *f = NSApp.keyWindow;
      if (!f) for (NSWindow *x in NSApp.orderedWindows) if (x.visible && x.canBecomeKeyWindow && !x.sheetParent) { f = x; break; }
      if (f) to = f.windowNumber;
    }
    NSDictionary *named = @{ @"Enter" : @[ @"\r", @36 ], @"Escape" : @[ @"\x1b", @53 ], @"Tab" : @[ @"\t", @48 ], @"Backspace" : @[ @"\x7f", @51 ], @"Down" : @[ [NSString stringWithFormat:@"%C", (unichar)NSDownArrowFunctionKey], @125 ] };
    NSDictionary *codes = @{ @"a" : @0, @"s" : @1, @"d" : @2, @"f" : @3, @"c" : @8, @"v" : @9, @"w" : @13, @"e" : @14, @"r" : @15, @"t" : @17, @"l" : @37, @"n" : @45, @"1" : @18, @"2" : @19, @"o" : @31, @"[" : @33, @"{" : @33, @"]" : @30 };
    NSEventModifierFlags f = Mods([a str:@"mods"]);
    NSMutableArray *keys = [NSMutableArray array];
    if ([a has:@"key"]) { NSArray *k = named[[a str:@"key"]] ?: @[ [a str:@"key"], codes[[a str:@"key"]] ?: @0 ]; [keys addObject:k]; }
    else { NSString *t = [a str:@"text"]; for (NSUInteger i = 0; i < t.length; i++) { NSString *c = [t substringWithRange:NSMakeRange(i, 1)]; [keys addObject:@[ c, codes[c.lowercaseString] ?: @0 ]]; } }
    NSTimeInterval t = NSProcessInfo.processInfo.systemUptime;
    for (NSArray *k in keys)
      for (NSNumber *y in @[ @(NSEventTypeKeyDown), @(NSEventTypeKeyUp) ])
        [NSApp postEvent:[NSEvent keyEventWithType:(NSEventType)y.unsignedIntegerValue location:NSZeroPoint modifierFlags:f timestamp:t += 0.01 windowNumber:to context:nil characters:k[0] charactersIgnoringModifiers:k[0] isARepeat:NO keyCode:[k[1] unsignedShortValue]] atStart:NO];
    return nil;
  };
  // Two fingers on the trackpad: `steps` movements of (dx, dy), then lifted.
  AsyncOps()[@"test.swipe"] = ^(Args *a, Done done) {
    DriftWindow *w = WindowWithId((uint64_t)[a num:@"win"]);
    NSPoint p = [w.window convertPointToScreen:At(w, a)];
    CGFloat top = NSMaxY(NSScreen.screens.firstObject.frame);
    int steps = (int)[a num:@"steps"];
    double dx = [a num:@"dx"], dy = [a num:@"dy"];
    for (int i = 0; i <= steps + 1; i++) {
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(i * 0.012 * NSEC_PER_SEC)), dispatch_get_main_queue(), ^{
        BOOL first = i == 0, last = i == steps + 1;
        CGEventRef c = CGEventCreateScrollWheelEvent2(NULL, kCGScrollEventUnitPixel, 2, first || last ? 0 : (int32_t)dy, first || last ? 0 : (int32_t)dx, 0);
        CGEventSetIntegerValueField(c, kCGScrollWheelEventIsContinuous, 1);
        CGEventSetIntegerValueField(c, kCGScrollWheelEventScrollPhase, first ? 1 : last ? 4 : 2); // began, ended, changed
        CGEventSetLocation(c, CGPointMake(p.x, top - p.y));
        CGEventSetIntegerValueField(c, kCGMouseEventWindowUnderMousePointer, w.window.windowNumber);
        CGEventSetIntegerValueField(c, kCGMouseEventWindowUnderMousePointerThatCanHandleThisEvent, w.window.windowNumber);
        CGEventSetIntegerValueField(c, (CGEventField)51, w.window.windowNumber);
        static auto place = (void (*)(CGEventRef, CGPoint))dlsym(RTLD_DEFAULT, "CGEventSetWindowLocation"); // real ones know where in the window they are
        if (place) place(c, CGPointMake([a num:@"x"], [a num:@"y"]));
        NSEvent *e = [NSEvent eventWithCGEvent:c];
        CFRelease(c);
        [NSApp postEvent:e atStart:NO];
        if (last) dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC / 20), dispatch_get_main_queue(), ^{ done(nil, @{ @"window" : @(e.windowNumber), @"mine" : @(w.window.windowNumber), @"precise" : @(e.hasPreciseScrollingDeltas) }); });
      });
    }
  };
  // A picture of one of Drift's own windows, and nothing else on the screen. An app may take those
  // without the Screen Recording permission.
  o[@"test.shot"] = ^id(Args *a) {
    auto take = (CGImageRef (*)(CGRect, uint32_t, uint32_t, uint32_t))dlsym(RTLD_DEFAULT, "CGWindowListCreateImage");
    DriftWindow *w = WindowWithId((uint64_t)[a num:@"win"]);
    CGImageRef i = take && w ? take(CGRectNull, 1 << 3, (uint32_t)w.window.windowNumber, 1 << 0) : NULL; // this window, without its shadow
    if (!i) return @NO;
    NSData *d = [[[NSBitmapImageRep alloc] initWithCGImage:i] representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
    CGImageRelease(i);
    return @([d writeToFile:[a str:@"file"] atomically:YES]);
  };
  // The processes of macOS's own web engine that work for Drift (other apps have theirs).
  o[@"test.webkit"] = ^id(Args *a) {
    NSMutableSet *all = [NSMutableSet set];
    void (^look)(NSView *) = ^(NSView *v) {
      NSMutableArray *todo = [NSMutableArray arrayWithObject:v];
      while (todo.count) {
        NSView *x = todo.lastObject; [todo removeLastObject]; [todo addObjectsFromArray:x.subviews];
        if (![x isKindOfClass:WKWebView.class]) continue;
        for (NSString *k in @[ @"_webProcessIdentifier", @"_gpuProcessIdentifier" ]) if ([x respondsToSelector:NSSelectorFromString(k)]) [all addObject:[x valueForKey:k] ?: @0];
        id pool = ((WKWebView *)x).configuration.processPool;
        for (NSString *k in @[ @"_networkProcessIdentifier", @"_gpuProcessIdentifier" ]) if ([pool respondsToSelector:NSSelectorFromString(k)]) [all addObject:[pool valueForKey:k] ?: @0];
      }
    };
    for (NSWindow *w in NSApp.windows) if (w.contentView) look(w.contentView);
    [all removeObject:@0];
    return all.allObjects;
  };
  o[@"test.windows"] = ^id(Args *a) {
    NSMutableArray *out = [NSMutableArray array];
    for (NSWindow *w in NSApp.windows) if (w.visible) [out addObject:[NSString stringWithFormat:@"%@ %ld %@", w.className, (long)w.windowNumber, NSStringFromSize(w.frame.size)]];
    return out;
  };
  o[@"test.handsoff"] = ^id(Args *a) { HandsOff(); return nil; };
  o[@"test.panels"] = ^id(Args *a) { // the Mac's own Save and Open panels that are up now
    NSMutableArray *out = [NSMutableArray array];
    for (NSWindow *w in NSApp.windows) if (w.visible && [w isKindOfClass:NSSavePanel.class]) [out addObject:@{ @"kind" : w.className, @"name" : ((NSSavePanel *)w).nameFieldStringValue ?: @"", @"folder" : ((NSSavePanel *)w).directoryURL.path ?: @"" }];
    return out;
  };
  o[@"test.panel"] = ^id(Args *a) {
    for (NSWindow *w in NSApp.windows) if (w.visible && [w isKindOfClass:NSSavePanel.class]) { if ([a flag:@"ok"]) [(NSSavePanel *)w ok:nil]; else [(NSSavePanel *)w cancel:nil]; return @YES; }
    return @NO;
  };
  o[@"test.views"] = ^id(Args *a) { // what's in the window, back to front
    NSMutableArray *out = [NSMutableArray array];
    for (NSView *v in WindowWithId((uint64_t)[a num:@"win"]).root.subviews) [out addObject:[NSString stringWithFormat:@"%@ %@ r%.0f%@", v.className, NSStringFromRect(v.frame), v.layer.cornerRadius, v.hidden ? @" hidden" : @""]];
    return out;
  };
}
