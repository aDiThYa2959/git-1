// Drift's windows: the interface (ui/*.html, drawn by WebKit) with web pages laid over it.
#import "drift.h"
#import <QuartzCore/QuartzCore.h>
#include <objc/runtime.h>

static uint64_t gLast;
static NSMapTable<NSNumber *, NSView *> *Views(void) { static NSMapTable *t = [NSMapTable strongToStrongObjectsMapTable]; return t; }
static NSMutableDictionary<NSNumber *, DriftWindow *> *Windows(void) { static NSMutableDictionary *d = [NSMutableDictionary dictionary]; return d; }
static NSView *ViewWithId(uint64_t i) { return [Views() objectForKey:@(i)]; }
DriftPage *PageWithId(uint64_t i) { NSView *v = ViewWithId(i); return [v isKindOfClass:DriftPage.class] ? (DriftPage *)v : nil; }
DriftWindow *WindowWithId(uint64_t i) { return Windows()[@(i)]; }

NSPoint TopLeft(NSPoint p) { return NSMakePoint(p.x, NSMaxY(NSScreen.screens.firstObject.frame) - p.y); }

NSColor *ColorFromCSS(NSString *css) {
  NSString *h = [css stringByTrimmingCharactersInSet:[NSCharacterSet characterSetWithCharactersInString:@"# "]];
  if (h.length == 3) h = [NSString stringWithFormat:@"%C%C%C%C%C%C", [h characterAtIndex:0], [h characterAtIndex:0], [h characterAtIndex:1], [h characterAtIndex:1], [h characterAtIndex:2], [h characterAtIndex:2]];
  unsigned long long v = strtoull(h.UTF8String, NULL, 16);
  CGFloat a = 1;
  if (h.length == 8) { a = ((v >> 24) & 0xff) / 255.0; } // Electron writes #AARRGGBB
  return [NSColor colorWithSRGBRed:((v >> 16) & 0xff) / 255.0 green:((v >> 8) & 0xff) / 255.0 blue:(v & 0xff) / 255.0 alpha:a];
}

// ---------------------------------------------------------------- the interface
@interface DriftUI () <WKScriptMessageHandler, WKNavigationDelegate, WKUIDelegate>
@end
static NSMutableDictionary<NSNumber *, void (^)(id, NSString *)> *Replies(void) { static NSMutableDictionary *d = [NSMutableDictionary dictionary]; return d; }
static NSEvent *gMouseDown;

// WebKit keeps its message handler alive, and the handler is the view itself: this breaks the loop.
@interface WeakHandler : NSObject <WKScriptMessageHandlerWithReply>
@property(weak) DriftUI *ui;
@end
@implementation WeakHandler
- (void)userContentController:(WKUserContentController *)c didReceiveScriptMessage:(WKScriptMessage *)m replyHandler:(void (^)(id, NSString *))reply {
  DriftUI *ui = self.ui;
  NSDictionary *b = [m.body isKindOfClass:NSDictionary.class] ? m.body : nil;
  NSString *channel = [b[@"channel"] isKindOfClass:NSString.class] ? b[@"channel"] : nil;
  if (!ui || !channel || !m.frameInfo.isMainFrame || !m.frameInfo.request.URL.isFileURL) return reply(nil, @"no");
  id payload = b[@"payload"] ?: NSNull.null;
  if ([channel isEqual:@"window-drag"]) { if (gMouseDown && gMouseDown.window == ui.window && (NSEvent.pressedMouseButtons & 1)) [ui.window performWindowDragWithEvent:gMouseDown]; return reply(nil, nil); }
  if ([channel isEqual:@"window-zoom"]) {
    NSString *does = [NSUserDefaults.standardUserDefaults stringForKey:@"AppleActionOnDoubleClick"];
    if ([does isEqual:@"Minimize"]) [ui.window performMiniaturize:nil]; else if (![does isEqual:@"None"]) [ui.window performZoom:nil];
    return reply(nil, nil);
  }
  if (ui.coverOf) { Tell(@"cover.message", @{ @"page" : @(ui.coverOf), @"channel" : channel, @"payload" : payload }); return reply(nil, nil); }
  if ([b[@"ask"] boolValue]) {
    static uint64_t last = 0;
    NSNumber *ident = @(++last);
    Replies()[ident] = [reply copy];
    Tell(@"ui.invoke", @{ @"view" : @(ui.ident), @"channel" : channel, @"payload" : payload, @"reply" : ident });
    return;
  }
  reply(nil, nil);
  Tell(@"ui.message", @{ @"view" : @(ui.ident), @"channel" : channel, @"payload" : payload });
}
@end

@implementation DriftUI
- (instancetype)initWithOpaque:(BOOL)opaque {
  WKWebViewConfiguration *c = [WKWebViewConfiguration new];
  c.websiteDataStore = [WKWebsiteDataStore nonPersistentDataStore];
  c.suppressesIncrementalRendering = NO;
  NSString *bridge = [NSString stringWithContentsOfFile:[Launch.resources stringByAppendingPathComponent:@"ui-bridge.js"] encoding:NSUTF8StringEncoding error:nil] ?: @"";
  [c.userContentController addUserScript:[[WKUserScript alloc] initWithSource:bridge injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];
  WeakHandler *h = [WeakHandler new];
  [c.userContentController addScriptMessageHandlerWithReply:h contentWorld:WKContentWorld.pageWorld name:@"drift"];
  if ((self = [super initWithFrame:NSMakeRect(0, 0, 100, 100) configuration:c])) {
    h.ui = self;
    _ident = ++gLast;
    self.navigationDelegate = self;
    self.UIDelegate = self;
    self.allowsBackForwardNavigationGestures = NO;
    self.allowsMagnification = NO;
    self.allowsLinkPreview = NO;
    self.autoresizingMask = NSViewNotSizable;
    if (@available(macOS 13.3, *)) self.inspectable = Launch.test;
    if (!opaque) { [self setValue:@NO forKey:@"drawsBackground"]; self.underPageBackgroundColor = NSColor.clearColor; }
  }
  return self;
}
- (void)open:(NSString *)path query:(NSDictionary *)query {
  NSURLComponents *u = [NSURLComponents componentsWithURL:[NSURL fileURLWithPath:path] resolvingAgainstBaseURL:NO];
  NSMutableArray *items = [NSMutableArray array];
  for (NSString *k in query) [items addObject:[NSURLQueryItem queryItemWithName:k value:[query[k] description]]];
  if (items.count) {
    u.queryItems = items;
    u.percentEncodedQuery = [u.percentEncodedQuery stringByReplacingOccurrencesOfString:@"+" withString:@"%2B"];
  }
  [self loadFileURL:u.URL allowingReadAccessToURL:[NSURL fileURLWithPath:path.stringByDeletingLastPathComponent]];
}
- (void)send:(NSString *)channel json:(NSString *)json {
  [self evaluateJavaScript:[NSString stringWithFormat:@"__drift(\"%@\", %@)", channel, json] completionHandler:nil];
}
- (void)userContentController:(WKUserContentController *)c didReceiveScriptMessage:(WKScriptMessage *)m {}
- (void)webView:(WKWebView *)w didFinishNavigation:(WKNavigation *)n { if (!self.coverOf) Tell(@"ui.loaded", @{ @"view" : @(self.ident) }); }
- (void)webViewWebContentProcessDidTerminate:(WKWebView *)w { Tell(@"ui.gone", @{ @"view" : @(self.ident) }); [self reload]; } // it reloads and is sent everything again
- (void)webView:(WKWebView *)w decidePolicyForNavigationAction:(WKNavigationAction *)a decisionHandler:(void (^)(WKNavigationActionPolicy))decide {
  NSURL *u = a.request.URL;
  // Only Drift's own files. On the error screen, "Try Again" goes to the page underneath.
  if (u.isFileURL && [u.path hasPrefix:Launch.resources]) return decide(WKNavigationActionPolicyAllow);
  decide(WKNavigationActionPolicyCancel);
  if (self.coverOf) Tell(@"cover.go", @{ @"page" : @(self.coverOf), @"url" : u.absoluteString ?: @"" });
}
- (WKWebView *)webView:(WKWebView *)w createWebViewWithConfiguration:(WKWebViewConfiguration *)c forNavigationAction:(WKNavigationAction *)a windowFeatures:(WKWindowFeatures *)f { return nil; }
- (void)willOpenMenu:(NSMenu *)menu withEvent:(NSEvent *)event { [menu removeAllItems]; [super willOpenMenu:menu withEvent:event]; } // Drift has its own menus
- (void)mouseDown:(NSEvent *)e { gMouseDown = e; [super mouseDown:e]; }
- (BOOL)acceptsFirstMouse:(NSEvent *)e { return NO; }
@end

// ---------------------------------------------------------------- the frame around a page
@implementation DriftPage { DriftUI *_cover; __weak NSView *_tools; }
- (instancetype)initWithFrame:(NSRect)f {
  if ((self = [super initWithFrame:f])) {
    _ident = ++gLast;
    self.wantsLayer = YES;
    self.layer.masksToBounds = YES;
    self.layer.backgroundColor = NSColor.whiteColor.CGColor;
  }
  return self;
}
- (BOOL)isFlipped { return YES; }
- (BOOL)acceptsFirstResponder { return YES; }
- (void)setContent:(NSView *)v {
  if (_content == v) return;
  [_content removeFromSuperview];
  _content = v;
  if (v) { v.autoresizingMask = NSViewNotSizable; [self addSubview:v positioned:NSWindowBelow relativeTo:_cover]; [self place]; }
}
- (void)cover:(NSString *)path query:(NSDictionary *)query {
  if (!path.length) { [_cover removeFromSuperview]; [_cover stopLoading]; _cover = nil; return; }
  if (!_cover) { _cover = [[DriftUI alloc] initWithOpaque:YES]; _cover.coverOf = self.ident; [self addSubview:_cover]; [self place]; }
  [_cover open:path query:query];
}
- (DriftUI *)coverView { return _cover; }
- (void)setFrameSize:(NSSize)s { [super setFrameSize:s]; [self place]; }
- (void)setDevtools:(BOOL)on { _devtools = on; [self place]; }
- (void)place {
  NSRect all = self.bounds, page = all;
  if (_devtools && _tab) { // the engine says how much of the frame its developer tools take
    void *raw = nullptr;
    NSView *tools = ardia_bridge_tab_view(_tab, 1, &raw) == ARDIA_BRIDGE_OK ? (__bridge_transfer NSView *)raw : nil;
    if (tools) {
      NSDictionary *l = EngineCall(@"tab", _tab, @{ @"op" : @"devToolsLayout", @"width" : @(all.size.width), @"height" : @(all.size.height) });
      NSRect (^r)(NSDictionary *) = ^(NSDictionary *d) { return NSMakeRect([d[@"x"] doubleValue], [d[@"y"] doubleValue], [d[@"width"] doubleValue], [d[@"height"] doubleValue]); };
      if (tools.superview != self) [self addSubview:tools positioned:NSWindowBelow relativeTo:_content];
      _tools = tools;
      tools.frame = r(l[@"devTools"]);
      page = r(l[@"page"]);
    }
  } else if (_tools) { [_tools removeFromSuperview]; _tools = nil; }
  if (!NSEqualRects(_content.frame, page)) _content.frame = page;
  _cover.frame = all;
}
@end

// ---------------------------------------------------------------- windows
@interface DriftRoot : NSView
@property(weak) DriftWindow *owner;
@property(strong) NSTrackingArea *edge;
@end
@interface DriftWindow ()
@property(strong) NSVisualEffectView *glass;
@property(weak) DriftUI *ui;
@property NSPoint buttons;
@property BOOL buttonsOn, watchingEdge, closing, ended;
@property NSRect normal;
- (void)layout;
- (void)placeButtons;
@end
@implementation DriftRoot
- (BOOL)isFlipped { return YES; }
- (void)setFrameSize:(NSSize)s { [super setFrameSize:s]; [self.owner layout]; }
- (void)updateTrackingAreas {
  [super updateTrackingAreas];
  if (self.edge) [self removeTrackingArea:self.edge];
  self.edge = nil;
  if (!self.owner.watchingEdge) return;
  self.edge = [[NSTrackingArea alloc] initWithRect:NSMakeRect(0, 0, 4, self.bounds.size.height) options:NSTrackingMouseEnteredAndExited | NSTrackingActiveInActiveApp owner:self userInfo:nil];
  [self addTrackingArea:self.edge];
}
- (void)tell:(BOOL)inside { Tell(@"win", @{ @"win" : @(self.owner.ident), @"name" : @"edge", @"inside" : @(inside) }); }
- (void)mouseEntered:(NSEvent *)e { if (e.trackingArea == self.edge) [self tell:YES]; else [super mouseEntered:e]; }
- (void)mouseExited:(NSEvent *)e { if (e.trackingArea == self.edge) [self tell:NO]; else [super mouseExited:e]; }
@end

@implementation DriftWindow { DriftRoot *_root; id _watch; }
@synthesize root = _root;
- (instancetype)initWithArgs:(Args *)a {
  if (!(self = [super init])) return nil;
  _ident = ++gLast;
  NSRect vis = NSScreen.mainScreen.visibleFrame;
  double w = MIN([a num:@"width"], vis.size.width), h = MIN([a num:@"height"], vis.size.height);
  NSPoint top = [a has:@"x"] ? NSMakePoint([a num:@"x"], [a num:@"y"]) : TopLeft(NSMakePoint(NSMidX(vis) - w / 2, NSMidY(vis) + h / 2));
  NSRect frame = NSMakeRect(top.x, NSMaxY(NSScreen.screens.firstObject.frame) - top.y - h, w, h);
  if (ardia_bridge_window_create(frame.origin.x, frame.origin.y, w, h, &_engine) != ARDIA_BRIDGE_OK) Fail(@"the engine could not open a window");
  void *raw = nullptr, *host = nullptr;
  ardia_bridge_window_object(_engine, 0, &raw);
  ardia_bridge_window_object(_engine, 1, &host);
  _window = (__bridge_transfer NSWindow *)raw;
  NSView *hostView = (__bridge_transfer NSView *)host;
  _window.title = [a str:@"title"];
  _window.titleVisibility = NSWindowTitleHidden;
  _window.titlebarAppearsTransparent = YES;
  _window.styleMask |= NSWindowStyleMaskFullSizeContentView | NSWindowStyleMaskResizable | NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskClosable;
  _window.collectionBehavior |= NSWindowCollectionBehaviorFullScreenPrimary;
  _window.contentMinSize = NSMakeSize(MAX(200, [a num:@"minWidth"]), MAX(200, [a num:@"minHeight"]));
  _window.tabbingMode = NSWindowTabbingModeDisallowed;
  [_window setFrame:frame display:NO];
  _root = [[DriftRoot alloc] initWithFrame:hostView.bounds];
  _root.owner = self;
  _root.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
  _root.wantsLayer = YES;
  [hostView addSubview:_root];
  _buttons = NSMakePoint([a num:@"buttonsX"], [a num:@"buttonsY"]);
  _buttonsOn = YES;
  _normal = frame;
  if ([a flag:@"vibrancy"]) [self setGlass:YES color:nil]; else [self setGlass:NO color:ColorFromCSS([a str:@"color"])];
  [self watch];
  Windows()[@(_ident)] = self;
  return self;
}
- (void)setGlass:(BOOL)on color:(NSColor *)color {
  if (on && !_glass) {
    NSVisualEffectView *g = [[NSVisualEffectView alloc] initWithFrame:_root.bounds];
    g.material = NSVisualEffectMaterialSidebar;
    g.blendingMode = NSVisualEffectBlendingModeBehindWindow;
    g.state = NSVisualEffectStateActive;
    g.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    [_root addSubview:g positioned:NSWindowBelow relativeTo:_root.subviews.firstObject];
    self.glass = g;
  } else if (!on) { [_glass removeFromSuperview]; self.glass = nil; }
  if (color) { _window.backgroundColor = color; _window.opaque = color.alphaComponent >= 1; _root.layer.backgroundColor = color.alphaComponent > 0 ? color.CGColor : nil; }
  else if (on) { _window.opaque = NO; _window.backgroundColor = NSColor.clearColor; _root.layer.backgroundColor = nil; }
}
- (void)useUI:(DriftUI *)ui {
  self.ui = ui;
  [_root addSubview:ui positioned:_glass ? NSWindowAbove : NSWindowBelow relativeTo:_glass];
  [self layout];
}
- (void)layout {
  self.ui.frame = _root.bounds;
  [self placeButtons];
}
// The close, minimise and zoom buttons sit where Arc has them, a little further in than usual.
- (void)placeButtons {
  if (_window.styleMask & NSWindowStyleMaskFullScreen) return;
  NSButton *a = [_window standardWindowButton:NSWindowCloseButton], *b = [_window standardWindowButton:NSWindowMiniaturizeButton], *c = [_window standardWindowButton:NSWindowZoomButton];
  NSView *box = a.superview.superview;
  if (!box) return;
  CGFloat h = a.frame.size.height, w = a.frame.size.width, gap = NSMinX(b.frame) - NSMaxX(a.frame);
  if (gap <= 0 || gap > 20) gap = 6;
  NSRect r = box.frame;
  r.size.height = h + 2 * _buttons.y;
  r.origin.y = box.superview.bounds.size.height - r.size.height;
  if (!NSEqualRects(box.frame, r)) box.frame = r;
  CGFloat x = _buttons.x;
  for (NSButton *x1 in @[ a, b, c ]) {
    NSPoint p = NSMakePoint(x, (a.superview.frame.size.height - h) / 2);
    if (!NSEqualPoints(x1.frame.origin, p)) [x1 setFrameOrigin:p];
    if (x1.hidden == _buttonsOn) x1.hidden = !_buttonsOn;
    x += w + gap;
  }
}
- (void)tell:(NSString *)name { if (!self.ended) Tell(@"win", @{ @"win" : @(_ident), @"name" : name }); }
- (void)watch {
  __weak DriftWindow *me = self;
  NSMutableArray *all = [NSMutableArray array];
  void (^on)(NSNotificationName, void (^)(DriftWindow *)) = ^(NSNotificationName n, void (^fn)(DriftWindow *)) {
    [all addObject:[NSNotificationCenter.defaultCenter addObserverForName:n object:self.window queue:nil usingBlock:^(NSNotification *) { if (me) fn(me); }]];
  };
  void (^remember)(DriftWindow *) = ^(DriftWindow *w) { if (!(w.window.styleMask & NSWindowStyleMaskFullScreen) && !w.window.zoomed && !w.window.miniaturized) w.normal = w.window.frame; };
  on(NSWindowDidResizeNotification, ^(DriftWindow *w) { remember(w); [w placeButtons]; [w tell:@"resize"]; });
  on(NSWindowDidMoveNotification, ^(DriftWindow *w) { remember(w); [w tell:@"move"]; });
  on(NSWindowDidBecomeKeyNotification, ^(DriftWindow *w) { [w placeButtons]; [w tell:@"focus"]; });
  on(NSWindowDidResignKeyNotification, ^(DriftWindow *w) { [w tell:@"blur"]; });
  on(NSWindowDidMiniaturizeNotification, ^(DriftWindow *w) { [w tell:@"minimize"]; });
  on(NSWindowDidDeminiaturizeNotification, ^(DriftWindow *w) { [w placeButtons]; [w tell:@"restore"]; });
  on(NSWindowDidEnterFullScreenNotification, ^(DriftWindow *w) { EngineCall(@"window", w.engine, @{ @"op" : @"setActedFullScreen", @"on" : @YES }); [w tell:@"enter-full-screen"]; });
  on(NSWindowDidExitFullScreenNotification, ^(DriftWindow *w) { EngineCall(@"window", w.engine, @{ @"op" : @"setActedFullScreen", @"on" : @NO }); [w placeButtons]; [w tell:@"leave-full-screen"]; });
  on(NSWindowWillCloseNotification, ^(DriftWindow *w) { [w finish]; });
  _watch = all;
}
- (void)finish {
  if (self.ended) return;
  [self tell:@"closed"];
  self.ended = YES;
  for (id o in _watch) [NSNotificationCenter.defaultCenter removeObserver:o];
  _watch = nil;
  [Windows() removeObjectForKey:@(_ident)];
}
@end

DriftWindow *WindowForEngine(uint64_t e) { for (DriftWindow *w in Windows().allValues) if (w.engine == e) return w; return nil; }
DriftWindow *WindowOf(NSWindow *n) { for (DriftWindow *w in Windows().allValues) if (w.window == n) return w; return nil; }
BOOL MayCloseWindow(uint64_t engine) {
  DriftWindow *w = WindowForEngine(engine);
  if (!w || w.closing) return YES;
  return [Ask(@"win.close", @{ @"win" : @(w.ident) }) ?: @YES boolValue];
}

// ---------------------------------------------------------------- keys, before a page sees them
static NSString *KeyName(NSEvent *e) {
  switch (e.keyCode) {
    case 53: return @"Escape"; case 36: case 76: return @"Enter"; case 48: return @"Tab"; case 51: return @"Backspace";
    case 123: return @"ArrowLeft"; case 124: return @"ArrowRight"; case 125: return @"ArrowDown"; case 126: return @"ArrowUp";
  }
  return e.charactersIgnoringModifiers ?: @"";
}
static uint64_t FocusedView(NSWindow *w) {
  NSResponder *r = w.firstResponder;
  for (NSView *v = [r isKindOfClass:NSView.class] ? (NSView *)r : nil; v; v = v.superview) {
    if ([v isKindOfClass:DriftPage.class]) return ((DriftPage *)v).ident;
    if ([v isKindOfClass:DriftUI.class] && !((DriftUI *)v).coverOf) return ((DriftUI *)v).ident;
  }
  return WindowOf(w).ui.ident;
}
static void WatchKeys(void) {
  static NSEventModifierFlags before = 0;
  [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskKeyDown | NSEventMaskFlagsChanged handler:^NSEvent *(NSEvent *e) {
    const NSEventModifierFlags f = e.modifierFlags & NSEventModifierFlagDeviceIndependentFlagsMask;
    NSString *type = @"keyDown", *key = nil;
    if (e.type == NSEventTypeFlagsChanged) {
      BOOL letGo = (before & NSEventModifierFlagControl) && !(f & NSEventModifierFlagControl);
      before = f;
      if (!letGo) return e;
      type = @"keyUp"; key = @"Control";
    } else {
      // Ordinary typing never comes through here: only Escape, and keys held with ⌘ or ⌃.
      if (e.keyCode != 53 && !(f & (NSEventModifierFlagCommand | NSEventModifierFlagControl))) return e;
      key = KeyName(e);
    }
    if (!WindowOf(e.window)) return e;
    id used = Ask(@"key", @{ @"view" : @(FocusedView(e.window)), @"type" : type, @"key" : key, @"meta" : @(!!(f & NSEventModifierFlagCommand)), @"control" : @(!!(f & NSEventModifierFlagControl)),
                             @"alt" : @(!!(f & NSEventModifierFlagOption)), @"shift" : @(!!(f & NSEventModifierFlagShift)) });
    return [used boolValue] ? nil : e;
  }];
}

// Two fingers across the sidebar change the space. macOS says exactly when fingers touch, move
// and lift, so nothing has to be guessed from the scrolling itself.
static void WatchSwipes(void) {
  static uint64_t view = 0;
  static double dx = 0, dy = 0;
  static int state = 0; // 0 idle, 1 deciding, 2 swiping, 3 ordinary scrolling
  [NSEvent addLocalMonitorForEventsMatchingMask:NSEventMaskScrollWheel handler:^NSEvent *(NSEvent *e) {
    if (!e.hasPreciseScrollingDeltas) return e;
    if (e.phase == NSEventPhaseBegan) {
      state = 0;
      DriftWindow *w = WindowOf(e.window);
      NSView *hit = w ? [w.window.contentView.superview hitTest:e.locationInWindow] : nil;
      while (hit && ![hit isKindOfClass:DriftUI.class] && ![hit isKindOfClass:DriftPage.class]) hit = hit.superview;
      if ([hit isKindOfClass:DriftUI.class] && (DriftUI *)hit == w.ui) { state = 1; view = w.ui.ident; dx = dy = 0; }
      if (Launch.test) Log(@"swipe began at %@ over %@: %d", NSStringFromPoint(e.locationInWindow), hit.className ?: @"nothing", state);
    }
    if (state == 0 || state == 3) return e;
    DriftUI *ui = (DriftUI *)ViewWithId(view);
    if (e.momentumPhase != NSEventPhaseNone) return state == 1 ? e : nil;
    dx += e.scrollingDeltaX; dy += e.scrollingDeltaY;
    if (state == 1) {
      if (fabs(dx) < 3 && fabs(dy) < 3) return e;
      state = fabs(dx) > fabs(dy) ? 2 : 3;
      if (state == 3) return e;
      [ui send:@"swipe" json:@"{\"phase\":\"began\"}"];
    }
    BOOL over = e.phase == NSEventPhaseEnded || e.phase == NSEventPhaseCancelled;
    [ui send:@"swipe" json:[NSString stringWithFormat:@"{\"phase\":\"%@\",\"dx\":%.2f,\"t\":%.4f}", e.phase == NSEventPhaseEnded ? @"ended" : e.phase == NSEventPhaseCancelled ? @"cancelled" : @"moved", e.scrollingDeltaX, e.timestamp]];
    if (over) state = 4; // the rest is momentum, which a swipe doesn't use
    return nil;
  }];
}

// ---------------------------------------------------------------- what the logic can ask for
static DriftWindow *Win(Args *a) { DriftWindow *w = WindowWithId((uint64_t)[a num:@"win"]); if (!w) Fail(@"that window is closed"); return w; }
static NSView *V(Args *a) { NSView *v = ViewWithId((uint64_t)[a num:@"view"]); if (!v) Fail(@"that view is closed"); return v; }

static NSComparisonResult OnTop(__kindof NSView *x, __kindof NSView *y, void *top) { return x == (__bridge NSView *)top ? NSOrderedDescending : y == (__bridge NSView *)top ? NSOrderedAscending : NSOrderedSame; }

void InstallWindowOps(void) {
  auto o = Ops();
  o[@"win.new"] = ^id(Args *a) { DriftWindow *w = [[DriftWindow alloc] initWithArgs:a]; return @{ @"win" : @(w.ident), @"engine" : @(w.engine) }; };
  o[@"win.holder"] = ^id(Args *a) { // see Session in shim/electron.js; never shown
    uint64_t w = 0;
    if (ardia_bridge_window_create(0, 0, 200, 200, &w) != ARDIA_BRIDGE_OK) return @0;
    EngineCall(@"window", w, @{ @"op" : @"setActiveProfile", @"profile" : @([a num:@"profile"]) });
    return @(w);
  };
  o[@"win.ui"] = ^id(Args *a) { [Win(a) useUI:(DriftUI *)V(a)]; return nil; };
  o[@"win.info"] = ^id(Args *a) {
    DriftWindow *w = Win(a);
    NSDictionary *(^r)(NSRect) = ^(NSRect f) { NSPoint p = TopLeft(NSMakePoint(NSMinX(f), NSMaxY(f))); return @{ @"x" : @(p.x), @"y" : @(p.y), @"width" : @(f.size.width), @"height" : @(f.size.height) }; };
    NSMutableDictionary *d = [r([w.window convertRectToScreen:[w.root convertRect:w.root.bounds toView:nil]]) mutableCopy];
    d[@"normal"] = r(w.normal);
    d[@"full"] = @(!!(w.window.styleMask & NSWindowStyleMaskFullScreen));
    d[@"minimized"] = @(w.window.miniaturized);
    d[@"zoomed"] = @(w.window.zoomed);
    d[@"visible"] = @(w.window.visible);
    d[@"number"] = @(w.window.windowNumber);
    return d;
  };
  o[@"win.show"] = ^id(Args *a) { DriftWindow *w = Win(a); [w.window makeKeyAndOrderFront:nil]; [w placeButtons]; [NSApp activateIgnoringOtherApps:YES]; [w tell:@"show"]; return nil; };
  o[@"win.hide"] = ^id(Args *a) { DriftWindow *w = Win(a); if (w.window.styleMask & NSWindowStyleMaskFullScreen) [w.window toggleFullScreen:nil]; [w.window orderOut:nil]; [w tell:@"hide"]; return nil; };
  o[@"win.focus"] = ^id(Args *a) { [Win(a).window makeKeyAndOrderFront:nil]; [NSApp activateIgnoringOtherApps:YES]; return nil; };
  o[@"win.close"] = ^id(Args *a) { DriftWindow *w = Win(a); dispatch_async(dispatch_get_main_queue(), ^{ if (!w.ended) [w.window performClose:nil]; }); return nil; };
  // ⌘W in a window that isn't one of Drift's own (a sign-in pop-up): closes that, not a tab behind it.
  o[@"win.closeOther"] = ^id(Args *a) {
    NSWindow *k = NSApp.keyWindow;
    if (!k || WindowOf(k) || k.sheetParent) return @NO;
    [k performClose:nil];
    return @YES;
  };
  o[@"win.destroy"] = ^id(Args *a) {
    DriftWindow *w = Win(a);
    w.closing = YES;
    [w.window orderOut:nil];
    uint64_t engine = w.engine;
    [w finish];
    dispatch_async(dispatch_get_main_queue(), ^{ EngineCall(@"window", engine, @{ @"op" : @"close" }); });
    return nil;
  };
  o[@"win.minimize"] = ^id(Args *a) { [Win(a).window miniaturize:nil]; return nil; };
  o[@"win.restore"] = ^id(Args *a) { [Win(a).window deminiaturize:nil]; return nil; };
  o[@"win.zoom"] = ^id(Args *a) { [Win(a).window zoom:nil]; return nil; };
  o[@"win.full"] = ^id(Args *a) {
    DriftWindow *w = Win(a);
    if ([a flag:@"on"] != !!(w.window.styleMask & NSWindowStyleMaskFullScreen)) dispatch_async(dispatch_get_main_queue(), ^{ [w.window toggleFullScreen:nil]; });
    return nil;
  };
  o[@"win.vibrancy"] = ^id(Args *a) { [Win(a) setGlass:[a flag:@"on"] color:nil]; return nil; };
  o[@"win.color"] = ^id(Args *a) { DriftWindow *w = Win(a); NSColor *c = ColorFromCSS([a str:@"color"]); [w setGlass:w.glass != nil color:w.glass ? nil : c]; return nil; };
  o[@"win.buttons"] = ^id(Args *a) { DriftWindow *w = Win(a); w.buttonsOn = [a flag:@"on"]; [w placeButtons]; return nil; };
  o[@"win.edge"] = ^id(Args *a) { DriftWindow *w = Win(a); w.watchingEdge = [a flag:@"on"]; [w.root updateTrackingAreas]; return nil; };

  o[@"ui.new"] = ^id(Args *a) { DriftUI *u = [[DriftUI alloc] initWithOpaque:[a flag:@"opaque"]]; [Views() setObject:u forKey:@(u.ident)]; return @(u.ident); };
  o[@"ui.load"] = ^id(Args *a) { [(DriftUI *)V(a) open:[a str:@"path"] query:[a obj:@"query"]]; return nil; };
  o[@"ui.send"] = ^id(Args *a) { [(DriftUI *)V(a) send:[a str:@"channel"] json:[a str:@"json"]]; return nil; };
  o[@"ui.reply"] = ^id(Args *a) {
    NSNumber *k = @([a num:@"reply"]);
    void (^r)(id, NSString *) = Replies()[k];
    [Replies() removeObjectForKey:k];
    id v = [NSJSONSerialization JSONObjectWithData:[[a str:@"json"] dataUsingEncoding:NSUTF8StringEncoding] options:NSJSONReadingFragmentsAllowed error:nil];
    if (r) r(v ?: NSNull.null, nil);
    return nil;
  };
  AsyncOps()[@"ui.eval"] = ^(Args *a, Done done) {
    [(DriftUI *)V(a) callAsyncJavaScript:[NSString stringWithFormat:@"return JSON.stringify(await (%@))", [a str:@"code"]] arguments:nil inFrame:nil inContentWorld:WKContentWorld.pageWorld completionHandler:^(id v, NSError *e) {
      done(e ? e.userInfo[@"WKJavaScriptExceptionMessage"] ?: e.localizedDescription : nil, [v isKindOfClass:NSString.class] ? [NSJSONSerialization JSONObjectWithData:[v dataUsingEncoding:NSUTF8StringEncoding] options:NSJSONReadingFragmentsAllowed error:nil] : nil);
    }];
  };

  o[@"page.new"] = ^id(Args *a) { DriftPage *p = [[DriftPage alloc] initWithFrame:NSMakeRect(0, 0, 800, 600)]; [Views() setObject:p forKey:@(p.ident)]; return @(p.ident); };
  o[@"page.attach"] = ^id(Args *a) {
    DriftPage *p = PageWithId((uint64_t)[a num:@"page"]);
    uint64_t tab = (uint64_t)[a num:@"tab"];
    p.tab = tab;
    void *raw = nullptr;
    if (tab && ardia_bridge_tab_view(tab, 0, &raw) == ARDIA_BRIDGE_OK) p.content = (__bridge_transfer NSView *)raw; else p.content = nil;
    return nil;
  };
  o[@"page.cover"] = ^id(Args *a) { [PageWithId((uint64_t)[a num:@"page"]) cover:[a str:@"path"] query:[a obj:@"query"]]; return nil; };
  o[@"page.devtools"] = ^id(Args *a) { PageWithId((uint64_t)[a num:@"page"]).devtools = [a flag:@"open"]; return nil; };

  o[@"view.frame"] = ^id(Args *a) {
    NSRect r = NSMakeRect([a num:@"x"], [a num:@"y"], [a num:@"width"], [a num:@"height"]);
    NSView *v = V(a);
    if (!NSEqualRects(v.frame, r)) v.frame = r;
    return nil;
  };
  o[@"view.radius"] = ^id(Args *a) { NSView *v = V(a); v.wantsLayer = YES; v.layer.cornerRadius = [a num:@"radius"]; v.layer.masksToBounds = YES; return nil; };
  o[@"view.color"] = ^id(Args *a) { NSView *v = V(a); if ([v isKindOfClass:DriftPage.class]) v.layer.backgroundColor = ColorFromCSS([a str:@"color"]).CGColor; return nil; };
  // Puts a view in the window, on top. One that's already there is only brought forward, so a
  // page isn't taken out of the window and drawn again.
  o[@"view.add"] = ^id(Args *a) {
    DriftWindow *w = Win(a);
    NSView *v = V(a);
    if (v.superview != w.root) { [w.root addSubview:v]; return nil; }
    if (w.root.subviews.lastObject == v) return nil;
    [w.root sortSubviewsUsingFunction:OnTop context:(__bridge void *)v];
    return nil;
  };
  o[@"view.remove"] = ^id(Args *a) { [V(a) removeFromSuperview]; return nil; };
  o[@"view.focus"] = ^id(Args *a) {
    NSView *v = V(a);
    if ([v isKindOfClass:DriftPage.class]) { DriftPage *p = (DriftPage *)v; v = p.coverView ?: p.content ?: p; }
    [v.window makeFirstResponder:v];
    return nil;
  };
  o[@"view.destroy"] = ^id(Args *a) {
    NSView *v = ViewWithId((uint64_t)[a num:@"view"]);
    if ([v isKindOfClass:DriftPage.class]) { [(DriftPage *)v cover:nil query:nil]; ((DriftPage *)v).content = nil; }
    [v removeFromSuperview];
    [Views() removeObjectForKey:@([a num:@"view"])];
    return nil;
  };
  WatchKeys();
  WatchSwipes();
}
