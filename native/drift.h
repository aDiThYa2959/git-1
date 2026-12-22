// Shared by the Mac side of Drift. The logic (what tabs, spaces and commands do) is JavaScript
// in core.js; these files give it windows, views, files and the rest of macOS.
#pragma once
#import <Cocoa/Cocoa.h>
#import <JavaScriptCore/JavaScriptCore.h>
#import <WebKit/WebKit.h>
#import "bridge.h"

// What a call from the logic was given.
@interface Args : NSObject
@property(readonly) JSValue *js;
- (instancetype)initWithJS:(JSValue *)js;
- (NSString *)str:(NSString *)key;       // "" when missing
- (double)num:(NSString *)key;
- (BOOL)flag:(NSString *)key;
- (BOOL)has:(NSString *)key;
- (NSData *)data:(NSString *)key;        // an ArrayBuffer
- (id)obj:(NSString *)key;               // dictionaries, arrays
- (NSDictionary *)all;
@end

typedef id (^Op)(Args *a);
typedef void (^Done)(NSString *error, id value);
typedef void (^AsyncOp)(Args *a, Done done);
// (Kept as `id` so that storing a block copies it.)
NSMutableDictionary<NSString *, id> *Ops(void);      // name → Op
NSMutableDictionary<NSString *, id> *AsyncOps(void); // name → AsyncOp

[[noreturn]] void Fail(NSString *why);   // reaches the logic as an Error
void Tell(NSString *event, id payload);  // → __drift_event
id Ask(NSString *question, id payload);  // → __drift_ask
JSValue *Bytes(NSData *data);            // → ArrayBuffer
void StartCore(void);
JSContext *Core(void);
void Log(NSString *format, ...) NS_FORMAT_FUNCTION(1, 2);

// How this copy of Drift was started.
@interface Launch : NSObject
@property(class, readonly) NSString *dataDir;    // state.json, icons, engine/
@property(class, readonly) NSString *resources;
@property(class, readonly) BOOL test;            // on the cloud Mac: nothing real is touched
@property(class, readonly) BOOL check;           // the installer is trying this copy out
@property(class, readonly) NSString *testScript;
@property(class, copy) NSString *chromium;       // the engine's version
@end

// window.mm
@interface DriftUI : WKWebView
@property(readonly) uint64_t ident;
@property(nonatomic) uint64_t coverOf;           // the page this error screen lies over, or 0
- (instancetype)initWithOpaque:(BOOL)opaque;
- (void)open:(NSString *)path query:(NSDictionary *)query;
- (void)send:(NSString *)channel json:(NSString *)json;
@end
@interface DriftPage : NSView                    // the frame a tab's page is drawn in
@property(readonly) uint64_t ident;
@property(nonatomic) uint64_t tab;
@property(strong, nonatomic) NSView *content;
@property(nonatomic) BOOL devtools;
- (void)cover:(NSString *)path query:(NSDictionary *)query;
- (DriftUI *)coverView;
@end
@interface DriftWindow : NSObject
@property(readonly) uint64_t ident;
@property(readonly) uint64_t engine;
@property(readonly) NSWindow *window;
@property(readonly) NSView *root;
@end
void InstallWindowOps(void);
void InstallStreamOps(void);
void InstallSystemOps(void);
void InstallTestOps(void); // only in test mode
DriftPage *PageWithId(uint64_t ident);
DriftWindow *WindowWithId(uint64_t ident);
DriftWindow *WindowForEngine(uint64_t engine);
DriftWindow *WindowOf(NSWindow *window);
BOOL MayCloseWindow(uint64_t engineWindow);
NSColor *ColorFromCSS(NSString *css);
NSPoint TopLeft(NSPoint screenPoint);

// main.mm
id EngineCall(NSString *target, uint64_t ident, NSDictionary *args);
void EngineStart(NSString *target, uint64_t ident, NSDictionary *args, Done done);
void ServiceCall(NSString *name, NSString *profile, NSString *json, Done done);
