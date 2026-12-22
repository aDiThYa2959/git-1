// Runs Drift's logic (core.js) in macOS's own JavaScript engine.
#import "drift.h"
#include <dlfcn.h>
#include <objc/runtime.h>
#include <unistd.h>

static JSContext *gCore;
JSContext *Core(void) { return gCore; }

void Log(NSString *format, ...) {
  va_list list; va_start(list, format);
  NSString *s = [[NSString alloc] initWithFormat:format arguments:list];
  va_end(list);
  fprintf(stderr, "DRIFT %s\n", s.UTF8String);
}
void Fail(NSString *why) { @throw [NSException exceptionWithName:@"Drift" reason:why userInfo:nil]; }

@implementation Args
- (instancetype)initWithJS:(JSValue *)js { if ((self = [super init])) _js = js; return self; }
- (JSValue *)at:(NSString *)key { return self.js.isObject ? self.js[key] : nil; }
- (BOOL)has:(NSString *)key { JSValue *v = [self at:key]; return v && !v.isUndefined && !v.isNull; }
- (NSString *)str:(NSString *)key { return [self has:key] ? [self at:key].toString : @""; }
- (double)num:(NSString *)key { double d = [self has:key] ? [self at:key].toDouble : 0; return isfinite(d) ? d : 0; }
- (BOOL)flag:(NSString *)key { return [self has:key] && [self at:key].toBool; }
- (id)obj:(NSString *)key { return [self has:key] ? [self at:key].toObject : nil; }
- (NSDictionary *)all { return self.js.isObject ? (self.js.toDictionary ?: @{}) : @{}; }
- (NSData *)data:(NSString *)key {
  if (![self has:key]) return NSData.data;
  JSContextRef ctx = self.js.context.JSGlobalContextRef;
  JSObjectRef o = JSValueToObject(ctx, [self at:key].JSValueRef, NULL);
  if (!o || JSValueGetTypedArrayType(ctx, o, NULL) != kJSTypedArrayTypeArrayBuffer) Fail([NSString stringWithFormat:@"%@ must be bytes", key]);
  return [NSData dataWithBytes:JSObjectGetArrayBufferBytesPtr(ctx, o, NULL) length:JSObjectGetArrayBufferByteLength(ctx, o, NULL)];
}
@end

JSValue *Bytes(NSData *data) {
  void *copy = malloc(data.length ?: 1);
  memcpy(copy, data.bytes, data.length);
  JSContextRef ctx = gCore.JSGlobalContextRef;
  JSObjectRef o = JSObjectMakeArrayBufferWithBytesNoCopy(ctx, copy, data.length, [](void *p, void *) { free(p); }, NULL, NULL);
  return [JSValue valueWithJSValueRef:o inContext:gCore];
}

NSMutableDictionary<NSString *, id> *Ops(void) { static NSMutableDictionary *d = [NSMutableDictionary dictionary]; return d; }
NSMutableDictionary<NSString *, id> *AsyncOps(void) { static NSMutableDictionary *d = [NSMutableDictionary dictionary]; return d; }

static JSValue *Value(id v) {
  if ([v isKindOfClass:JSValue.class]) return v;
  return [JSValue valueWithObject:v ?: NSNull.null inContext:gCore];
}

static void Report(JSValue *e) {
  if (!e || e.isUndefined || e.isNull) return;
  Log(@"error: %@\n%@", e, e.isObject ? e[@"stack"] : @"");
}

void Tell(NSString *event, id payload) {
  if (!gCore) return;
  @autoreleasepool { [gCore[@"__drift_event"] callWithArguments:@[ event, Value(payload ?: @{}) ]]; }
}
id Ask(NSString *question, id payload) {
  if (!gCore) return nil;
  JSValue *v = [gCore[@"__drift_ask"] callWithArguments:@[ question, Value(payload ?: @{}) ]];
  return !v || v.isUndefined || v.isNull ? nil : v.toObject;
}

void StartCore(void) {
  JSContext *ctx = gCore = [[JSContext alloc] init];
  ctx.name = @"Drift";
  ctx.exceptionHandler = ^(JSContext *c, JSValue *e) { Report(e); c.exception = e; };
  // Something failed and nothing was waiting for it: that belongs in the log, not nowhere.
  if (auto watch = (void (*)(JSGlobalContextRef, JSObjectRef, JSValueRef *))dlsym(RTLD_DEFAULT, "JSGlobalContextSetUnhandledRejectionCallback")) {
    JSValue *heard = [JSValue valueWithObject:^(JSValue *promise, JSValue *why) { Report(why); } inContext:ctx];
    watch(ctx.JSGlobalContextRef, JSValueToObject(ctx.JSGlobalContextRef, heard.JSValueRef, NULL), NULL);
  }
  JSValue *host = [JSValue valueWithNewObjectInContext:ctx];
  host[@"call"] = ^JSValue *(NSString *name, JSValue *args) {
    Op op = Ops()[name];
    JSContext *c = JSContext.currentContext;
    @try {
      if (!op) Fail([@"no such call: " stringByAppendingString:name]);
      return Value(op([[Args alloc] initWithJS:args]));
    } @catch (NSException *e) {
      c.exception = [JSValue valueWithNewErrorFromMessage:e.reason ?: e.name inContext:c];
      return [JSValue valueWithUndefinedInContext:c];
    }
  };
  host[@"start"] = ^(NSString *name, JSValue *args, JSValue *answer) {
    AsyncOp op = AsyncOps()[name];
    __block BOOL answered = NO;
    Done done = ^(NSString *error, id value) {
      dispatch_block_t send = ^{
        if (answered) return;
        answered = YES;
        [answer callWithArguments:@[ error ?: (id)NSNull.null, Value(value) ]];
      };
      if (NSThread.isMainThread) send(); else dispatch_async(dispatch_get_main_queue(), send);
    };
    @try {
      if (!op) Fail([@"no such request: " stringByAppendingString:name]);
      op([[Args alloc] initWithJS:args], done);
    } @catch (NSException *e) { done(e.reason ?: e.name, nil); }
  };
  ctx[@"__host"] = host;
  if (@available(macOS 13.3, *)) ctx.inspectable = Launch.test;
  NSString *file = [Launch.resources stringByAppendingPathComponent:@"core.js"];
  NSString *code = [NSString stringWithContentsOfFile:file encoding:NSUTF8StringEncoding error:nil];
  if (!code) { Log(@"core.js is missing"); return; }
  [ctx evaluateScript:code withSourceURL:[NSURL fileURLWithPath:file]];
  if (Launch.testScript.length) {
    NSString *t = [NSString stringWithContentsOfFile:Launch.testScript encoding:NSUTF8StringEncoding error:nil];
    if (t) [ctx evaluateScript:t withSourceURL:[NSURL fileURLWithPath:Launch.testScript]];
    else { Log(@"there's no test script at %@", Launch.testScript); _exit(4); }
  }
}
