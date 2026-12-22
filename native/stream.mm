// Streaming services, drawn by Apple's WebKit in an ordinary Drift tab. WebKit comes with
// Apple's FairPlay copy protection, the one Safari uses, which is what lets a service send a Mac
// its best picture. Sound goes from WebKit straight to macOS: nothing here changes, converts or
// records it.
#import "drift.h"

static NSString *const kWatch = // runs apart from the page's own scripts, in every frame
  @"(() => {"
   "  const say = (m) => window.webkit.messageHandlers.drift.postMessage(m);"
   "  const icons = () => { if (window !== top) return; const l = [...document.querySelectorAll('link[rel~=icon],link[rel=\"shortcut icon\"],link[rel=apple-touch-icon]')].map(x => x.href).filter(Boolean); say({ name: 'icon', icons: l.length ? l : [new URL('/favicon.ico', location.href).href] }); };"
   "  if (document.readyState === 'complete') icons(); else addEventListener('load', icons, { once: true });"
   "  const size = (e) => { const v = e.target; if (v instanceof HTMLVideoElement && v.videoWidth && v.clientWidth >= 400) say({ name: 'picture', width: v.videoWidth, height: v.videoHeight }); };"
   "  for (const n of ['resize', 'playing', 'loadedmetadata']) document.addEventListener(n, size, true);"
   "  let was = false;"
   "  const sound = () => { const now = [...document.querySelectorAll('video,audio')].some(m => !m.paused && !m.ended && !m.muted && m.volume > 0); if (now !== was) { was = now; say({ name: 'audio', audible: now }); } };"
   "  for (const n of ['playing', 'pause', 'ended', 'emptied', 'volumechange']) document.addEventListener(n, () => setTimeout(sound, 50), true);"
   "  document.addEventListener('webkitpresentationmodechanged', (e) => say({ name: 'float', on: e.target.webkitPresentationMode === 'picture-in-picture' }), true);"
   "})();";
static NSString *const kFloat =
  @"const v = [...document.querySelectorAll('video')].filter(m => !m.paused && m.videoWidth && m.webkitSupportsPresentationMode && m.webkitSupportsPresentationMode('picture-in-picture'))"
   ".sort((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight)[0]; if (!v) return false; v.webkitSetPresentationMode(on ? 'picture-in-picture' : 'inline'); return on;";

@interface StreamPage : NSObject <WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, WKDownloadDelegate>
@property uint64_t page;
@property(strong) WKWebView *web;
@property(strong) NSMutableArray<NSWindow *> *popups;
@property(copy) NSString *slept; // its address while asleep
@property(strong) NSMapTable<WKDownload *, NSMutableDictionary *> *saving; // what Drift's list shows about each
@end
static NSMutableDictionary<NSNumber *, StreamPage *> *Pages(void) { static NSMutableDictionary *d = [NSMutableDictionary dictionary]; return d; }
static NSUUID *StoreId(NSString *name) { // the same profile always gets the same store
  uint8_t b[16] = { 0x44, 0x72, 0x69, 0x66, 0x74 };
  NSData *d = [name dataUsingEncoding:NSUTF8StringEncoding];
  uint64_t h = 1469598103934665603ULL;
  for (NSUInteger i = 0; i < d.length; i++) h = (h ^ ((const uint8_t *)d.bytes)[i]) * 1099511628211ULL;
  memcpy(b + 8, &h, 8);
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  return [[NSUUID alloc] initWithUUIDBytes:b];
}
static WKWebsiteDataStore *StoreFor(NSString *name) {
  static NSMutableDictionary *open = [NSMutableDictionary dictionary];
  if (!open[name]) open[name] = [name isEqual:@"private"] ? [WKWebsiteDataStore nonPersistentDataStore] : [WKWebsiteDataStore dataStoreForIdentifier:StoreId(name)];
  return open[name];
}

@implementation StreamPage
- (void)tell:(NSString *)name with:(NSDictionary *)more {
  NSMutableDictionary *d = [more ?: @{} mutableCopy];
  d[@"page"] = @(self.page); d[@"name"] = name;
  Tell(@"web", d);
}
- (void)make:(NSString *)store {
  NSString *safari = [NSBundle bundleWithPath:@"/Applications/Safari.app"].infoDictionary[@"CFBundleShortVersionString"];
  WKWebViewConfiguration *c = [WKWebViewConfiguration new];
  c.websiteDataStore = StoreFor(store); // stays signed in, separately for each profile
  // WebKit leaves its version out inside apps, and some services then refuse to play.
  c.applicationNameForUserAgent = [NSString stringWithFormat:@"Version/%@ Safari/605.1.15", safari.length ? safari : @"18.0"];
  c.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone;
  c.allowsAirPlayForMediaPlayback = YES;
  c.preferences.elementFullscreenEnabled = YES;
  WKContentWorld *own = [WKContentWorld worldWithName:@"drift"];
  [c.userContentController addUserScript:[[WKUserScript alloc] initWithSource:kWatch injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:NO inContentWorld:own]];
  // Passkeys here take a permission only Apple gives out, so sites aren't told of them and offer another way.
  [c.userContentController addUserScript:[[WKUserScript alloc] initWithSource:@"delete window.PublicKeyCredential" injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:NO]];
  [c.userContentController addScriptMessageHandler:self contentWorld:own name:@"drift"];
  WKWebView *w = self.web = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 800, 600) configuration:c];
  w.navigationDelegate = self;
  w.UIDelegate = self;
  w.allowsBackForwardNavigationGestures = YES;
  w.allowsMagnification = YES;
  w.underPageBackgroundColor = NSColor.blackColor;
  if (@available(macOS 13.3, *)) w.inspectable = YES;
  for (NSString *k in @[ @"URL", @"title", @"loading", @"canGoBack", @"canGoForward", @"fullscreenState" ]) [w addObserver:self forKeyPath:k options:0 context:NULL];
  PageWithId(self.page).content = w;
}
- (void)end {
  WKWebView *w = self.web;
  if (!w) return;
  for (NSString *k in @[ @"URL", @"title", @"loading", @"canGoBack", @"canGoForward", @"fullscreenState" ]) [w removeObserver:self forKeyPath:k];
  [w.configuration.userContentController removeAllScriptMessageHandlers];
  [w pauseAllMediaPlaybackWithCompletionHandler:nil];
  [w stopLoading];
  w.navigationDelegate = nil; w.UIDelegate = nil;
  DriftPage *p = PageWithId(self.page);
  if (p.content == w) p.content = nil;
  for (NSWindow *x in [self.popups copy]) [x close];
  self.web = nil;
}
- (void)observeValueForKeyPath:(NSString *)key ofObject:(id)o change:(NSDictionary *)c context:(void *)x {
  WKWebView *w = self.web;
  if (o != w) return;
  if ([key isEqual:@"URL"]) { if (w.URL) [self tell:@"url" with:@{ @"url" : w.URL.absoluteString }]; }
  else if ([key isEqual:@"title"]) [self tell:@"title" with:@{ @"title" : w.title ?: @"" }];
  else if ([key isEqual:@"loading"]) [self tell:@"loading" with:@{ @"loading" : @(w.loading) }];
  else if ([key isEqual:@"fullscreenState"]) { if (w.fullscreenState == WKFullscreenStateNotInFullscreen) [w.window makeFirstResponder:w]; } // WebKit makes the full-screen window itself
  else [self tell:@"nav" with:@{ @"back" : @(w.canGoBack), @"forward" : @(w.canGoForward) }];
}
- (void)userContentController:(WKUserContentController *)c didReceiveScriptMessage:(WKScriptMessage *)m {
  NSDictionary *d = [m.body isKindOfClass:NSDictionary.class] ? m.body : nil;
  NSString *name = d[@"name"];
  if (m.webView != self.web || ![@[ @"icon", @"picture", @"audio", @"float" ] containsObject:name ?: @""]) return;
  [self tell:name with:d];
}
- (void)webView:(WKWebView *)w didFailProvisionalNavigation:(WKNavigation *)n withError:(NSError *)e {
  // Not failures: a page replaced by the next one, and links that hand over to an app.
  if (w != self.web || e.code == NSURLErrorCancelled || [e.domain isEqual:@"WebKitErrorDomain"]) return;
  NSDictionary *names = @{ @(NSURLErrorNotConnectedToInternet) : @"ERR_INTERNET_DISCONNECTED", @(NSURLErrorCannotFindHost) : @"ERR_NAME_NOT_RESOLVED", @(NSURLErrorTimedOut) : @"ERR_CONNECTION_TIMED_OUT", @(NSURLErrorCannotConnectToHost) : @"ERR_CONNECTION_REFUSED" };
  [self tell:@"fail" with:@{ @"code" : @(-2), @"description" : names[@(e.code)] ?: e.localizedDescription, @"url" : [e.userInfo[NSURLErrorFailingURLStringErrorKey] description] ?: @"" }];
}
- (void)webViewWebContentProcessDidTerminate:(WKWebView *)w { if (w == self.web) [self tell:@"gone" with:nil]; }
- (void)webView:(WKWebView *)w decidePolicyForNavigationAction:(WKNavigationAction *)a decisionHandler:(void (^)(WKNavigationActionPolicy))decide {
  NSURL *u = a.request.URL;
  BOOL page = [@[ @"https", @"http", @"about", @"blob", @"data" ] containsObject:u.scheme.lowercaseString ?: @""];
  if (page && w == self.web && a.targetFrame.isMainFrame && a.navigationType == WKNavigationTypeLinkActivated && (a.modifierFlags & NSEventModifierFlagCommand)) { // ⌘-click
    [self tell:@"open" with:@{ @"url" : u.absoluteString, @"background" : @YES }];
    return decide(WKNavigationActionPolicyCancel);
  }
  if (page && a.shouldPerformDownload) return decide(WKNavigationActionPolicyDownload);
  decide(page ? WKNavigationActionPolicyAllow : WKNavigationActionPolicyCancel);
}
- (void)webView:(WKWebView *)w decidePolicyForNavigationResponse:(WKNavigationResponse *)r decisionHandler:(void (^)(WKNavigationResponsePolicy))decide {
  NSString *how = [r.response isKindOfClass:NSHTTPURLResponse.class] ? [(NSHTTPURLResponse *)r.response valueForHTTPHeaderField:@"Content-Disposition"].lowercaseString : nil;
  decide(!r.canShowMIMEType || [how hasPrefix:@"attachment"] ? WKNavigationResponsePolicyDownload : WKNavigationResponsePolicyAllow);
}
// Files a page offers. They go through the same list and settings as Chromium's downloads.
- (void)save:(WKDownload *)d {
  static uint64_t last = 0;
  if (!self.saving) self.saving = [NSMapTable strongToStrongObjectsMapTable];
  d.delegate = self;
  [self.saving setObject:[@{ @"id" : [NSString stringWithFormat:@"web%llu", ++last], @"startTime" : @(NSDate.date.timeIntervalSince1970 * 1000), @"url" : d.originalRequest.URL.absoluteString ?: @"" } mutableCopy] forKey:d];
}
- (void)tellAbout:(WKDownload *)d state:(NSString *)state {
  NSMutableDictionary *about = [self.saving objectForKey:d];
  if (!about) return;
  about[@"state"] = state;
  about[@"received"] = @(d.progress.completedUnitCount); about[@"total"] = @(MAX(0, d.progress.totalUnitCount));
  [self tell:@"download" with:@{ @"about" : [about copy] }];
  if (![state isEqual:@"downloading"]) [self.saving removeObjectForKey:d];
}
- (void)webView:(WKWebView *)w navigationAction:(WKNavigationAction *)a didBecomeDownload:(WKDownload *)d { [self save:d]; }
- (void)webView:(WKWebView *)w navigationResponse:(WKNavigationResponse *)r didBecomeDownload:(WKDownload *)d { [self save:d]; }
- (void)download:(WKDownload *)d decideDestinationUsingResponse:(NSURLResponse *)r suggestedFilename:(NSString *)name completionHandler:(void (^)(NSURL *))done {
  NSDictionary *how = Ask(@"whereToSave", @{ @"page" : @(self.page) });
  NSURL *folder = [NSURL fileURLWithPath:how[@"folder"] ?: [NSHomeDirectory() stringByAppendingPathComponent:@"Downloads"]];
  NSFileManager *fm = NSFileManager.defaultManager;
  void (^to)(NSURL *) = ^(NSURL *u) {
    NSMutableDictionary *about = [self.saving objectForKey:d];
    about[@"filename"] = u.lastPathComponent ?: name;
    if (u) about[@"path"] = u.path;
    [self tellAbout:d state:u ? @"downloading" : @"cancelled"];
    done(u);
  };
  if (how && ![how[@"ask"] boolValue]) { // straight into the folder, under a name that's still free
    NSURL *u = [folder URLByAppendingPathComponent:name];
    for (int n = 1; [fm fileExistsAtPath:u.path]; n++) u = [folder URLByAppendingPathComponent:[NSString stringWithFormat:@"%@ (%d)%@", name.stringByDeletingPathExtension, n, name.pathExtension.length ? [@"." stringByAppendingString:name.pathExtension] : @""]];
    return to(u);
  }
  NSSavePanel *p = [NSSavePanel savePanel];
  p.nameFieldStringValue = name;
  p.directoryURL = folder;
  void (^chosen)(NSModalResponse) = ^(NSModalResponse r) {
    NSURL *u = r == NSModalResponseOK ? p.URL : nil;
    if (u) [fm trashItemAtURL:u resultingItemURL:nil error:nil]; // macOS has asked whether to replace it; WebKit wants the place empty
    to(u);
  };
  if (self.web.window) [p beginSheetModalForWindow:self.web.window completionHandler:chosen]; else [p beginWithCompletionHandler:chosen];
}
- (void)downloadDidFinish:(WKDownload *)d {
  NSString *path = [self.saving objectForKey:d][@"path"];
  if (path) { // so that macOS checks a program before it's first opened, as with any download
    NSMutableDictionary *from = [@{ (__bridge NSString *)kLSQuarantineTypeKey : (__bridge NSString *)kLSQuarantineTypeWebDownload, (__bridge NSString *)kLSQuarantineAgentNameKey : @"Drift" } mutableCopy];
    if (self.web.URL) from[(__bridge NSString *)kLSQuarantineOriginURLKey] = self.web.URL;
    [[NSURL fileURLWithPath:path] setResourceValue:from forKey:NSURLQuarantinePropertiesKey error:nil];
  }
  [self tellAbout:d state:@"finished"];
}
- (void)download:(WKDownload *)d didFailWithError:(NSError *)e resumeData:(NSData *)resume { [self tellAbout:d state:e.code == NSURLErrorCancelled ? @"cancelled" : @"failed"]; }
- (void)webView:(WKWebView *)w runOpenPanelWithParameters:(WKOpenPanelParameters *)o initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(NSArray<NSURL *> *))done {
  NSOpenPanel *p = [NSOpenPanel openPanel];
  p.canChooseFiles = YES;
  p.canChooseDirectories = o.allowsDirectories;
  p.allowsMultipleSelection = o.allowsMultipleSelection;
  [p beginSheetModalForWindow:w.window completionHandler:^(NSModalResponse r) { done(r == NSModalResponseOK ? p.URLs : nil); }];
}
- (WKWebView *)webView:(WKWebView *)w createWebViewWithConfiguration:(WKWebViewConfiguration *)c forNavigationAction:(WKNavigationAction *)a windowFeatures:(WKWindowFeatures *)f {
  if (a.navigationType == WKNavigationTypeLinkActivated && !f.width) { [self tell:@"open" with:@{ @"url" : a.request.URL.absoluteString ?: @"", @"background" : @NO }]; return nil; }
  NSSize size = NSMakeSize(f.width ? f.width.doubleValue : 520, f.height ? f.height.doubleValue : 680); // a sign-in window
  WKWebView *popup = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, size.width, size.height) configuration:c];
  popup.navigationDelegate = self;
  popup.UIDelegate = self;
  NSWindow *x = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, size.width, size.height) styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskResizable backing:NSBackingStoreBuffered defer:NO];
  x.releasedWhenClosed = NO;
  x.title = a.request.URL.host ?: @"Drift";
  x.contentView = popup;
  if (!self.popups) self.popups = [NSMutableArray array];
  [self.popups addObject:x];
  [x center];
  [x makeKeyAndOrderFront:nil];
  return popup;
}
- (void)webViewDidClose:(WKWebView *)w {
  if (w == self.web) return;
  NSWindow *x = w.window;
  [x close];
  dispatch_async(dispatch_get_main_queue(), ^{ if (x) [self.popups removeObject:x]; });
}
- (void)webView:(WKWebView *)w runJavaScriptAlertPanelWithMessage:(NSString *)message initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(void))done {
  NSAlert *a = [NSAlert new];
  a.messageText = frame.request.URL.host ?: @"This page";
  a.informativeText = message;
  [a beginSheetModalForWindow:w.window completionHandler:^(NSModalResponse) { done(); }];
}
- (void)webView:(WKWebView *)w runJavaScriptConfirmPanelWithMessage:(NSString *)message initiatedByFrame:(WKFrameInfo *)frame completionHandler:(void (^)(BOOL))done {
  NSAlert *a = [NSAlert new];
  a.messageText = frame.request.URL.host ?: @"This page";
  a.informativeText = message;
  [a addButtonWithTitle:@"OK"]; [a addButtonWithTitle:@"Cancel"];
  [a beginSheetModalForWindow:w.window completionHandler:^(NSModalResponse r) { done(r == NSAlertFirstButtonReturn); }];
}
@end

void InstallStreamOps(void) {
  auto o = Ops();
  StreamPage *(^P)(Args *) = ^StreamPage *(Args *a) { return Pages()[@([a num:@"page"])]; };
  o[@"web.new"] = ^id(Args *a) {
    StreamPage *p = [StreamPage new];
    p.page = (uint64_t)[a num:@"page"];
    [p make:[a flag:@"private"] ? @"private" : [a str:@"store"]];
    Pages()[@(p.page)] = p;
    return nil;
  };
  o[@"web.close"] = ^id(Args *a) { [P(a) end]; [Pages() removeObjectForKey:@([a num:@"page"])]; return nil; };
  o[@"web.load"] = ^id(Args *a) { NSURL *u = [NSURL URLWithString:[a str:@"url"]]; if (u) [P(a).web loadRequest:[NSURLRequest requestWithURL:u]]; return nil; };
  o[@"web.do"] = ^id(Args *a) {
    WKWebView *w = P(a).web;
    NSString *op = [a str:@"op"];
    if ([op isEqual:@"goBack"]) [w goBack]; else if ([op isEqual:@"goForward"]) [w goForward]; else if ([op isEqual:@"reload"]) { if (w.URL) [w reload]; }
    else if ([op isEqual:@"reloadIgnoringCache"]) [w reloadFromOrigin]; else if ([op isEqual:@"stop"]) [w stopLoading];
    return nil;
  };
  o[@"web.zoom"] = ^id(Args *a) { P(a).web.pageZoom = [a num:@"factor"]; return nil; };
  o[@"web.mute"] = ^id(Args *a) {
    // Only when you mute the tab yourself.
    WKWebView *w = P(a).web;
    SEL s = NSSelectorFromString(@"_setPageMuted:");
    if ([w respondsToSelector:s]) { void (*f)(id, SEL, NSUInteger) = (void (*)(id, SEL, NSUInteger))[w methodForSelector:s]; f(w, s, [a flag:@"muted"] ? 1 : 0); }
    return nil;
  };
  o[@"web.find"] = ^id(Args *a) {
    StreamPage *p = P(a);
    WKFindConfiguration *f = [WKFindConfiguration new];
    f.backwards = ![a flag:@"forward"];
    [p.web findString:[a str:@"text"] withConfiguration:f completionHandler:^(WKFindResult *r) { [p tell:@"found" with:@{ @"found" : @(r.matchFound) }]; }];
    return nil;
  };
  o[@"web.inspect"] = ^id(Args *a) { // the same inspector Safari has
    id i = [P(a).web valueForKey:@"_inspector"];
    SEL s = NSSelectorFromString(@"show");
    if ([i respondsToSelector:s]) { void (*f)(id, SEL) = (void (*)(id, SEL))[i methodForSelector:s]; f(i, s); }
    return nil;
  };
  o[@"web.print"] = ^id(Args *a) {
    WKWebView *w = P(a).web;
    if (!w.window) return nil;
    NSPrintOperation *op = [w printOperationWithPrintInfo:NSPrintInfo.sharedPrintInfo];
    op.view.frame = w.bounds;
    [op runOperationModalForWindow:w.window delegate:nil didRunSelector:NULL contextInfo:NULL];
    return nil;
  };
  o[@"web.sleep"] = ^id(Args *a) {
    StreamPage *p = P(a);
    if (!p.web.URL || p.web.fullscreenState != WKFullscreenStateNotInFullscreen) return @NO;
    p.slept = p.web.URL.absoluteString;
    [p.web loadHTMLString:@"" baseURL:nil];
    return @YES;
  };
  o[@"web.wake"] = ^id(Args *a) { StreamPage *p = P(a); if (p.slept) { [p.web loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:p.slept]]]; p.slept = nil; } return nil; };
  auto later = AsyncOps();
  void (^run)(WKWebView *, NSString *, NSDictionary *, Done) = ^(WKWebView *w, NSString *code, NSDictionary *args, Done done) {
    if (!w) return done(nil, nil);
    [w callAsyncJavaScript:code arguments:args inFrame:nil inContentWorld:WKContentWorld.pageWorld completionHandler:^(id v, NSError *e) { done(e ? e.userInfo[@"WKJavaScriptExceptionMessage"] ?: e.localizedDescription : nil, v); }];
  };
  later[@"web.eval"] = ^(Args *a, Done done) { run(P(a).web, [NSString stringWithFormat:@"return await (%@)", [a str:@"code"]], @{}, done); };
  later[@"web.float"] = ^(Args *a, Done done) { run(P(a).web, kFloat, @{ @"on" : @([a flag:@"on"]) }, done); };
  later[@"web.clear"] = ^(Args *a, Done done) {
    WKWebsiteDataStore *s = StoreFor([a str:@"store"]);
    [s removeDataOfTypes:WKWebsiteDataStore.allWebsiteDataTypes modifiedSince:NSDate.distantPast completionHandler:^{ done(nil, nil); }];
  };
  later[@"web.clearSite"] = ^(Args *a, Done done) { // one site only: cookies and everything it saved
    WKWebsiteDataStore *s = StoreFor([a str:@"store"]);
    NSString *site = [a str:@"site"];
    [s fetchDataRecordsOfTypes:WKWebsiteDataStore.allWebsiteDataTypes completionHandler:^(NSArray<WKWebsiteDataRecord *> *all) {
      NSArray *mine = [all filteredArrayUsingPredicate:[NSPredicate predicateWithBlock:^BOOL(WKWebsiteDataRecord *r, NSDictionary *) { return [r.displayName isEqual:site]; }]];
      [s removeDataOfTypes:WKWebsiteDataStore.allWebsiteDataTypes forDataRecords:mine completionHandler:^{ done(nil, @{ @"count" : @(mine.count) }); }];
    }];
  };
}
