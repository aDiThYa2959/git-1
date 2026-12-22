// Files, keys, dialogs, menus, the network: what Drift's logic needs from macOS.
#import "drift.h"
#import <CommonCrypto/CommonCrypto.h>
#import <CommonCrypto/CommonKeyDerivation.h>
#import <ImageIO/ImageIO.h>
#import <IOKit/ps/IOPowerSources.h>
#import <IOKit/ps/IOPSKeys.h>
#import <LocalAuthentication/LocalAuthentication.h>
#import <Security/Security.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#import <SystemConfiguration/SystemConfiguration.h>
#include <sqlite3.h>
#include <sys/socket.h>
#include <netinet/in.h>
#include <sys/stat.h>

// ---------------------------------------------------------------- files
static void Check(BOOL ok, NSString *what, NSString *path) {
  if (ok) return;
  const char *code = errno == ENOENT ? "ENOENT" : errno == EACCES ? "EACCES" : errno == EPERM ? "EPERM" : errno == EEXIST ? "EEXIST" : "EIO";
  Fail([NSString stringWithFormat:@"%s: %@ '%@' (%s)", code, what, path, strerror(errno)]);
}
static NSDictionary *StatOf(NSString *path) {
  struct stat s;
  Check(stat(path.fileSystemRepresentation, &s) == 0, @"stat", path);
  return @{ @"name" : path.lastPathComponent, @"kind" : S_ISDIR(s.st_mode) ? @"dir" : S_ISREG(s.st_mode) ? @"file" : @"other",
            @"size" : @(s.st_size), @"mtimeMs" : @(s.st_mtimespec.tv_sec * 1000.0 + s.st_mtimespec.tv_nsec / 1e6), @"mode" : @(s.st_mode) };
}
static NSData *ReadFile(NSString *path) {
  errno = 0;
  NSError *e = nil;
  NSData *d = [NSData dataWithContentsOfFile:path options:0 error:&e];
  if (!d) { errno = e.code == NSFileReadNoSuchFileError ? ENOENT : e.code == NSFileReadNoPermissionError ? EACCES : EIO; Check(NO, @"open", path); }
  return d;
}
// Written beside the old file and swapped in, so a crash or a full disk can't leave half a file.
static void WriteFile(NSString *path, NSData *data, mode_t mode) {
  NSError *e = nil;
  if (![data writeToFile:path options:NSDataWritingAtomic error:&e]) {
    errno = e.code == NSFileNoSuchFileError ? ENOENT : e.code == NSFileWriteNoPermissionError ? EACCES : e.code == NSFileWriteOutOfSpaceError ? ENOSPC : EIO;
    Check(NO, @"write", path);
  }
  if (mode) chmod(path.fileSystemRepresentation, mode);
}
static void InstallFiles(void) {
  auto o = Ops();
  NSFileManager *fm = NSFileManager.defaultManager;
  o[@"fs.exists"] = ^id(Args *a) { return @([fm fileExistsAtPath:[a str:@"path"]]); };
  o[@"fs.stat"] = ^id(Args *a) { return StatOf([a str:@"path"]); };
  o[@"fs.read"] = ^id(Args *a) { return Bytes(ReadFile([a str:@"path"])); };
  o[@"fs.readText"] = ^id(Args *a) {
    NSData *d = ReadFile([a str:@"path"]);
    return [[NSString alloc] initWithData:d encoding:NSUTF8StringEncoding] ?: [[NSString alloc] initWithData:d encoding:NSISOLatin1StringEncoding] ?: @"";
  };
  o[@"fs.write"] = ^id(Args *a) { WriteFile([a str:@"path"], [a data:@"bytes"], (mode_t)[a num:@"mode"]); return nil; };
  o[@"fs.writeText"] = ^id(Args *a) { WriteFile([a str:@"path"], [[a str:@"text"] dataUsingEncoding:NSUTF8StringEncoding], (mode_t)[a num:@"mode"]); return nil; };
  o[@"fs.list"] = ^id(Args *a) {
    NSString *dir = [a str:@"path"];
    NSArray *names = [fm contentsOfDirectoryAtPath:dir error:nil];
    if (!names) { errno = [fm fileExistsAtPath:dir] ? EACCES : ENOENT; Check(NO, @"list", dir); }
    NSMutableArray *out = [NSMutableArray array];
    for (NSString *n in names) {
      BOOL isDir = NO;
      [fm fileExistsAtPath:[dir stringByAppendingPathComponent:n] isDirectory:&isDir];
      [out addObject:@{ @"name" : n, @"kind" : isDir ? @"dir" : @"file", @"mtimeMs" : @0 }];
    }
    return out;
  };
  o[@"fs.mkdir"] = ^id(Args *a) { errno = EACCES; Check([fm createDirectoryAtPath:[a str:@"path"] withIntermediateDirectories:YES attributes:nil error:nil], @"mkdir", [a str:@"path"]); return nil; };
  o[@"fs.mkdtemp"] = ^id(Args *a) {
    char *t = strdup([[a str:@"prefix"] stringByAppendingString:@"XXXXXX"].fileSystemRepresentation);
    char *made = mkdtemp(t);
    NSString *s = made ? @(made) : nil;
    free(t);
    Check(s != nil, @"mkdtemp", [a str:@"prefix"]);
    return s;
  };
  o[@"fs.rename"] = ^id(Args *a) { Check(rename([a str:@"from"].fileSystemRepresentation, [a str:@"to"].fileSystemRepresentation) == 0, @"rename", [a str:@"from"]); return nil; };
  BOOL (^copy)(NSString *, NSString *, BOOL) = ^BOOL(NSString *from, NSString *to, BOOL deep) {
    if (![fm fileExistsAtPath:from]) { errno = ENOENT; return NO; }
    if (!deep) [fm removeItemAtPath:to error:nil];
    errno = EACCES;
    return [fm copyItemAtPath:from toPath:to error:nil];
  };
  o[@"fs.copy"] = ^id(Args *a) { Check(copy([a str:@"from"], [a str:@"to"], [a flag:@"deep"]), @"copy", [a str:@"from"]); return nil; };
  AsyncOps()[@"fs.copyLater"] = ^(Args *a, Done done) {
    NSString *from = [a str:@"from"], *to = [a str:@"to"];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{ BOOL ok = copy(from, to, YES); done(ok ? nil : [@"could not copy " stringByAppendingString:from], nil); });
  };
  o[@"fs.remove"] = ^id(Args *a) {
    NSString *p = [a str:@"path"];
    if ([a flag:@"deep"]) { errno = ENOENT; Check([fm removeItemAtPath:p error:nil], @"remove", p); }
    else Check(unlink(p.fileSystemRepresentation) == 0, @"remove", p);
    return nil;
  };
}

// ---------------------------------------------------------------- keys and hashes
static NSData *Crypt(CCOperation op, NSData *key, NSData *iv, NSData *in) {
  NSMutableData *out = [NSMutableData dataWithLength:in.length + 32];
  size_t n = 0;
  if (iv.length != 16 || (key.length != 16 && key.length != 32)) Fail(@"wrong key size");
  if (CCCrypt(op, kCCAlgorithmAES, kCCOptionPKCS7Padding, key.bytes, key.length, iv.bytes, in.bytes, in.length, out.mutableBytes, out.length, &n) != kCCSuccess) Fail(@"wrong key or damaged data");
  // CommonCrypto doesn't complain about bad padding on its own, so check that something sensible came out.
  if (op == kCCDecrypt && (in.length == 0 || in.length % 16 || in.length - n < 1 || in.length - n > 16)) Fail(@"wrong key or damaged data");
  out.length = n;
  return out;
}
// P-256 keys in the PKCS#8 form earlier versions of Drift stored passkeys in.
static const uint8_t kP8Head[] = { 0x30, 0x81, 0x87, 0x02, 0x01, 0x00, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86,
                                   0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x04, 0x6d, 0x30, 0x6b, 0x02, 0x01, 0x01, 0x04, 0x20 };
static const uint8_t kP8Mid[] = { 0xa1, 0x44, 0x03, 0x42, 0x00 };
static const uint8_t kSpkiHead[] = { 0x30, 0x59, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x03, 0x42, 0x00 };
static void InstallCrypto(void) {
  auto o = Ops();
  o[@"crypto.random"] = ^id(Args *a) {
    NSMutableData *d = [NSMutableData dataWithLength:(NSUInteger)[a num:@"n"]];
    if (SecRandomCopyBytes(kSecRandomDefault, d.length, d.mutableBytes) != 0) Fail(@"no random numbers");
    return Bytes(d);
  };
  o[@"crypto.uuid"] = ^id(Args *a) { return NSUUID.UUID.UUIDString.lowercaseString; };
  o[@"crypto.hash"] = ^id(Args *a) {
    NSData *d = [a data:@"bytes"];
    NSString *alg = [a str:@"alg"];
    uint8_t out[CC_SHA512_DIGEST_LENGTH];
    if ([alg isEqual:@"sha256"]) { CC_SHA256(d.bytes, (CC_LONG)d.length, out); return Bytes([NSData dataWithBytes:out length:CC_SHA256_DIGEST_LENGTH]); }
    if ([alg isEqual:@"sha512"]) { CC_SHA512(d.bytes, (CC_LONG)d.length, out); return Bytes([NSData dataWithBytes:out length:CC_SHA512_DIGEST_LENGTH]); }
    if ([alg isEqual:@"sha1"]) { CC_SHA1(d.bytes, (CC_LONG)d.length, out); return Bytes([NSData dataWithBytes:out length:CC_SHA1_DIGEST_LENGTH]); }
    Fail([@"no such hash: " stringByAppendingString:alg]);
  };
  o[@"crypto.pbkdf2"] = ^id(Args *a) {
    NSData *pw = [a data:@"password"], *salt = [a data:@"salt"];
    NSMutableData *out = [NSMutableData dataWithLength:(NSUInteger)[a num:@"length"]];
    CCPseudoRandomAlgorithm prf = [[a str:@"digest"] isEqual:@"sha256"] ? kCCPRFHmacAlgSHA256 : kCCPRFHmacAlgSHA1;
    if (CCKeyDerivationPBKDF(kCCPBKDF2, (const char *)pw.bytes, pw.length, (const uint8_t *)salt.bytes, salt.length, prf, (unsigned)[a num:@"rounds"], (uint8_t *)out.mutableBytes, out.length) != 0) Fail(@"key derivation failed");
    return Bytes(out);
  };
  o[@"crypto.aesDecrypt"] = ^id(Args *a) { return Bytes(Crypt(kCCDecrypt, [a data:@"key"], [a data:@"iv"], [a data:@"bytes"])); };
  o[@"crypto.aesEncrypt"] = ^id(Args *a) { return Bytes(Crypt(kCCEncrypt, [a data:@"key"], [a data:@"iv"], [a data:@"bytes"])); };
  o[@"crypto.ecNew"] = ^id(Args *a) {
    SecKeyRef key = SecKeyCreateRandomKey((__bridge CFDictionaryRef)@{ (id)kSecAttrKeyType : (id)kSecAttrKeyTypeECSECPrimeRandom, (id)kSecAttrKeySizeInBits : @256 }, NULL);
    if (!key) Fail(@"could not make a key");
    NSData *raw = CFBridgingRelease(SecKeyCopyExternalRepresentation(key, NULL)); // 04 ‖ x ‖ y ‖ d
    CFRelease(key);
    if (raw.length != 97) Fail(@"could not make a key");
    NSData *point = [raw subdataWithRange:NSMakeRange(0, 65)], *d = [raw subdataWithRange:NSMakeRange(65, 32)];
    NSMutableData *p8 = [NSMutableData dataWithBytes:kP8Head length:sizeof kP8Head];
    [p8 appendData:d]; [p8 appendBytes:kP8Mid length:sizeof kP8Mid]; [p8 appendData:point];
    NSMutableData *spki = [NSMutableData dataWithBytes:kSpkiHead length:sizeof kSpkiHead];
    [spki appendData:point];
    JSValue *v = [JSValue valueWithNewObjectInContext:Core()];
    v[@"pkcs8"] = Bytes(p8); v[@"spki"] = Bytes(spki);
    v[@"x"] = Bytes([raw subdataWithRange:NSMakeRange(1, 32)]); v[@"y"] = Bytes([raw subdataWithRange:NSMakeRange(33, 32)]);
    return v;
  };
  o[@"crypto.ecSign"] = ^id(Args *a) {
    NSData *p8 = [a data:@"pkcs8"];
    if (p8.length != 138 || memcmp(p8.bytes, kP8Head, sizeof kP8Head)) Fail(@"unknown key format");
    NSMutableData *raw = [[p8 subdataWithRange:NSMakeRange(138 - 65, 65)] mutableCopy];
    [raw appendData:[p8 subdataWithRange:NSMakeRange(sizeof kP8Head, 32)]];
    SecKeyRef key = SecKeyCreateWithData((__bridge CFDataRef)raw, (__bridge CFDictionaryRef)@{ (id)kSecAttrKeyType : (id)kSecAttrKeyTypeECSECPrimeRandom, (id)kSecAttrKeyClass : (id)kSecAttrKeyClassPrivate }, NULL);
    if (!key) Fail(@"unknown key format");
    NSData *sig = CFBridgingRelease(SecKeyCreateSignature(key, kSecKeyAlgorithmECDSASignatureMessageX962SHA256, (__bridge CFDataRef)[a data:@"bytes"], NULL));
    CFRelease(key);
    if (!sig) Fail(@"could not sign");
    return Bytes(sig);
  };
  // The key that locks saved passwords. macOS asks before letting a new build of Drift read it.
  AsyncOps()[@"keychain.key"] = ^(Args *a, Done done) {
    if (Launch.test) return done(nil, @{ @"password" : @"cloud-test" });
    NSString *service = [a str:@"service"], *account = [a str:@"account"];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
      CFTypeRef found = NULL;
      OSStatus s = SecItemCopyMatching((__bridge CFDictionaryRef)@{ (id)kSecClass : (id)kSecClassGenericPassword, (id)kSecAttrService : service, (id)kSecReturnData : @YES, (id)kSecMatchLimit : (id)kSecMatchLimitOne }, &found);
      if (s == errSecSuccess) return done(nil, @{ @"password" : [[NSString alloc] initWithData:CFBridgingRelease(found) encoding:NSUTF8StringEncoding] ?: @"" });
      if (s != errSecItemNotFound) return done([NSString stringWithFormat:@"keychain said %d", (int)s], nil);
      uint8_t raw[16];
      if (SecRandomCopyBytes(kSecRandomDefault, sizeof raw, raw) != 0) return done(@"no random numbers", nil);
      NSString *fresh = [[NSData dataWithBytes:raw length:sizeof raw] base64EncodedStringWithOptions:0];
      s = SecItemAdd((__bridge CFDictionaryRef)@{ (id)kSecClass : (id)kSecClassGenericPassword, (id)kSecAttrService : service, (id)kSecAttrAccount : account, (id)kSecValueData : [fresh dataUsingEncoding:NSUTF8StringEncoding] }, NULL);
      done(s == errSecSuccess ? nil : [NSString stringWithFormat:@"keychain said %d", (int)s], @{ @"password" : fresh });
    });
  };
  Ops()[@"touchid.can"] = ^id(Args *a) { return @(!Launch.test && [[LAContext new] canEvaluatePolicy:LAPolicyDeviceOwnerAuthentication error:nil]); };
  AsyncOps()[@"touchid.ask"] = ^(Args *a, Done done) {
    LAContext *c = [LAContext new];
    [c evaluatePolicy:LAPolicyDeviceOwnerAuthentication localizedReason:[a str:@"reason"].length ? [a str:@"reason"] : @"continue" reply:^(BOOL ok, NSError *e) {
      done(ok ? nil : e.localizedDescription ?: @"cancelled", nil);
      (void)c;
    }];
  };
}

// ---------------------------------------------------------------- databases (read only copies)
static NSMutableDictionary<NSNumber *, NSValue *> *gDbs;
static void InstallSql(void) {
  gDbs = [NSMutableDictionary dictionary];
  auto o = Ops();
  static uint64_t last = 0;
  sqlite3 *(^db)(Args *) = ^sqlite3 *(Args *a) { NSValue *v = gDbs[@([a num:@"db"])]; if (!v) Fail(@"database is closed"); return (sqlite3 *)v.pointerValue; };
  o[@"sql.open"] = ^id(Args *a) {
    sqlite3 *d = NULL;
    if (sqlite3_open_v2([a str:@"path"].fileSystemRepresentation, &d, SQLITE_OPEN_READWRITE, NULL) != SQLITE_OK) { NSString *why = d ? @(sqlite3_errmsg(d)) : @"can't open"; sqlite3_close(d); Fail(why); }
    gDbs[@(++last)] = [NSValue valueWithPointer:d];
    return @(last);
  };
  o[@"sql.close"] = ^id(Args *a) { sqlite3_close_v2(db(a)); [gDbs removeObjectForKey:@([a num:@"db"])]; return nil; };
  o[@"sql.all"] = ^id(Args *a) {
    sqlite3 *d = db(a);
    sqlite3_stmt *st = NULL;
    if (sqlite3_prepare_v2(d, [a str:@"sql"].UTF8String, -1, &st, NULL) != SQLITE_OK) Fail(@(sqlite3_errmsg(d)));
    int i = 0;
    for (id p in [a obj:@"params"]) {
      i++;
      if ([p isKindOfClass:NSString.class]) sqlite3_bind_text(st, i, [p UTF8String], -1, SQLITE_TRANSIENT);
      else if ([p isKindOfClass:NSDictionary.class]) sqlite3_bind_int64(st, i, [p[@"big"] longLongValue]);
      else if ([p isKindOfClass:NSNumber.class] && [p doubleValue] == (double)[p longLongValue]) sqlite3_bind_int64(st, i, [p longLongValue]);
      else if ([p isKindOfClass:NSNumber.class]) sqlite3_bind_double(st, i, [p doubleValue]);
      else sqlite3_bind_null(st, i);
    }
    NSMutableArray *names = [NSMutableArray array];
    int cols = sqlite3_column_count(st);
    for (int c = 0; c < cols; c++) [names addObject:@(sqlite3_column_name(st, c))];
    JSContext *js = Core();
    JSValue *rows = [JSValue valueWithNewArrayInContext:js];
    NSUInteger n = 0;
    int r;
    while ((r = sqlite3_step(st)) == SQLITE_ROW) {
      @autoreleasepool {
        JSValue *row = [JSValue valueWithNewArrayInContext:js];
        for (int c = 0; c < cols; c++) {
          id v = NSNull.null;
          switch (sqlite3_column_type(st, c)) {
            case SQLITE_INTEGER: { sqlite3_int64 x = sqlite3_column_int64(st, c); v = llabs(x) < (1LL << 53) ? (id)@{ @"big" : @(x).stringValue } : @{ @"big" : @(x).stringValue }; break; }
            case SQLITE_FLOAT: v = @(sqlite3_column_double(st, c)); break;
            case SQLITE_TEXT: v = [[NSString alloc] initWithBytes:sqlite3_column_text(st, c) length:(NSUInteger)sqlite3_column_bytes(st, c) encoding:NSUTF8StringEncoding] ?: @""; break;
            case SQLITE_BLOB: v = Bytes([NSData dataWithBytes:sqlite3_column_blob(st, c) length:(NSUInteger)sqlite3_column_bytes(st, c)]); break;
          }
          row[(NSUInteger)c] = v;
        }
        rows[n++] = row;
      }
    }
    NSString *why = r == SQLITE_DONE ? nil : @(sqlite3_errmsg(d));
    sqlite3_finalize(st);
    if (why) Fail(why);
    JSValue *out = [JSValue valueWithNewObjectInContext:js];
    out[@"names"] = names; out[@"rows"] = rows;
    return out;
  };
}

// ---------------------------------------------------------------- other programs, the network
@interface Fetcher : NSObject <NSURLSessionDataDelegate>
@property(strong) NSMutableDictionary<NSNumber *, NSMutableDictionary *> *jobs;
@property(strong) NSURLSession *session;
@end
@implementation Fetcher
- (instancetype)init {
  if ((self = [super init])) {
    _jobs = [NSMutableDictionary dictionary];
    NSURLSessionConfiguration *c = NSURLSessionConfiguration.ephemeralSessionConfiguration; // no cookies, nothing kept
    c.HTTPCookieAcceptPolicy = NSHTTPCookieAcceptPolicyNever;
    c.HTTPShouldSetCookies = NO;
    c.timeoutIntervalForRequest = 20;
    _session = [NSURLSession sessionWithConfiguration:c delegate:self delegateQueue:NSOperationQueue.mainQueue];
  }
  return self;
}
- (void)get:(Args *)a done:(Done)done {
  NSURL *url = [NSURL URLWithString:[a str:@"url"]];
  if (!url || ![@[ @"http", @"https" ] containsObject:url.scheme.lowercaseString ?: @""]) return done(@"not a web address", nil);
  NSMutableURLRequest *r = [NSMutableURLRequest requestWithURL:url];
  r.HTTPMethod = [a str:@"method"];
  [r setValue:[NSString stringWithFormat:@"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/%@.0.0.0 Safari/537.36", [Launch.chromium componentsSeparatedByString:@"."].firstObject] forHTTPHeaderField:@"User-Agent"];
  NSDictionary *h = [a obj:@"headers"];
  for (NSString *k in h) [r setValue:[h[k] description] forHTTPHeaderField:k];
  if ([a str:@"body"].length) r.HTTPBody = [[a str:@"body"] dataUsingEncoding:NSUTF8StringEncoding];
  NSURLSessionDataTask *t = [self.session dataTaskWithRequest:r];
  self.jobs[@(t.taskIdentifier)] = [@{ @"done" : [done copy], @"data" : [NSMutableData data], @"manual" : @([a flag:@"manual"]), @"max" : @([a num:@"max"]), @"until" : [[a str:@"until"] dataUsingEncoding:NSUTF8StringEncoding] } mutableCopy];
  [t resume];
}
- (void)URLSession:(NSURLSession *)s task:(NSURLSessionTask *)t willPerformHTTPRedirection:(NSHTTPURLResponse *)r newRequest:(NSURLRequest *)q completionHandler:(void (^)(NSURLRequest *))go {
  go([self.jobs[@(t.taskIdentifier)][@"manual"] boolValue] ? nil : q);
}
- (void)URLSession:(NSURLSession *)s dataTask:(NSURLSessionDataTask *)t didReceiveData:(NSData *)d {
  NSMutableDictionary *j = self.jobs[@(t.taskIdentifier)];
  NSMutableData *all = j[@"data"];
  NSData *until = j[@"until"]; // what's wanted ends here, so the rest isn't downloaded
  NSUInteger from = all.length > until.length ? all.length - until.length : 0;
  [all appendData:d];
  BOOL enough = until.length && [all rangeOfData:until options:0 range:NSMakeRange(from, all.length - from)].location != NSNotFound;
  if (enough || all.length > [j[@"max"] unsignedLongLongValue]) { j[@"full"] = @YES; [t cancel]; }
}
- (void)URLSession:(NSURLSession *)s task:(NSURLSessionTask *)t didCompleteWithError:(NSError *)e {
  NSMutableDictionary *j = self.jobs[@(t.taskIdentifier)];
  if (!j) return;
  [self.jobs removeObjectForKey:@(t.taskIdentifier)];
  Done done = j[@"done"];
  NSHTTPURLResponse *r = (NSHTTPURLResponse *)t.response;
  if ((e && !j[@"full"]) || ![r isKindOfClass:NSHTTPURLResponse.class]) return done(e.localizedDescription ?: @"no answer", nil);
  JSValue *v = [JSValue valueWithNewObjectInContext:Core()];
  v[@"status"] = @(r.statusCode); v[@"url"] = r.URL.absoluteString; v[@"headers"] = r.allHeaderFields; v[@"bytes"] = Bytes(j[@"data"]); v[@"cut"] = j[@"full"] ?: @NO;
  done(nil, v);
}
@end

static void InstallRest(void) {
  auto o = Ops();
  auto later = AsyncOps();
  static Fetcher *fetcher = [Fetcher new];
  later[@"net.get"] = ^(Args *a, Done done) { [fetcher get:a done:done]; };
  o[@"net.online"] = ^id(Args *a) {
    struct sockaddr zero = {}; zero.sa_len = sizeof zero; zero.sa_family = AF_INET;
    SCNetworkReachabilityRef r = SCNetworkReachabilityCreateWithAddress(NULL, &zero);
    SCNetworkReachabilityFlags f = 0;
    BOOL ok = r && SCNetworkReachabilityGetFlags(r, &f) && (f & kSCNetworkReachabilityFlagsReachable) && !(f & kSCNetworkReachabilityFlagsConnectionRequired);
    if (r) CFRelease(r);
    return @(ok);
  };
  later[@"proc.run"] = ^(Args *a, Done done) {
    NSTask *t = [NSTask new];
    t.executableURL = [NSURL fileURLWithPath:[a str:@"file"]];
    NSMutableArray *args = [NSMutableArray array];
    for (id x in [a obj:@"args"]) [args addObject:[x description]];
    t.arguments = args;
    NSPipe *out = [NSPipe pipe], *err = [NSPipe pipe], *in = [NSPipe pipe];
    t.standardOutput = out; t.standardError = err; t.standardInput = in;
    double limit = [a num:@"timeout"] / 1000;
    NSData *input = [[a str:@"input"] dataUsingEncoding:NSUTF8StringEncoding];
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
      NSError *e = nil;
      if (![t launchAndReturnError:&e]) return done(e.localizedDescription, nil);
      if (input.length) [in.fileHandleForWriting writeData:input error:nil];
      [in.fileHandleForWriting closeAndReturnError:nil];
      if (limit > 0) dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(limit * NSEC_PER_SEC)), dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{ if (t.running) [t terminate]; });
      __block NSData *errors = nil;
      dispatch_group_t g = dispatch_group_create();
      dispatch_group_async(g, dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{ errors = [err.fileHandleForReading readDataToEndOfFileAndReturnError:nil]; });
      NSData *text = [out.fileHandleForReading readDataToEndOfFileAndReturnError:nil];
      dispatch_group_wait(g, DISPATCH_TIME_FOREVER);
      [t waitUntilExit];
      NSString *(^s)(NSData *) = ^NSString *(NSData *d) { return [[NSString alloc] initWithData:d ?: NSData.data encoding:NSUTF8StringEncoding] ?: @""; };
      done(nil, @{ @"code" : @(t.terminationStatus), @"out" : s(text), @"err" : s(errors) });
    });
  };

  o[@"log"] = ^id(Args *a) { Log(@"%@: %@", [a str:@"level"], [a str:@"text"]); return nil; };
  static NSMutableDictionary<NSNumber *, NSTimer *> *timers = [NSMutableDictionary dictionary];
  o[@"timer.start"] = ^id(Args *a) {
    NSNumber *ident = @([a num:@"id"]);
    BOOL every = [a flag:@"every"];
    double s = [a num:@"ms"] / 1000;
    if (s <= 0) { dispatch_async(dispatch_get_main_queue(), ^{ Tell(@"timer", @{ @"id" : ident }); }); return nil; }
    NSTimer *t = [NSTimer timerWithTimeInterval:s repeats:every block:^(NSTimer *) {
      if (!every) [timers removeObjectForKey:ident];
      Tell(@"timer", @{ @"id" : ident });
    }];
    if (s >= 1) t.tolerance = s / 5; // lets macOS do several things in one wake-up
    timers[ident] = t;
    [NSRunLoop.mainRunLoop addTimer:t forMode:NSRunLoopCommonModes];
    return nil;
  };
  o[@"timer.stop"] = ^id(Args *a) { NSNumber *k = @([a num:@"id"]); [timers[k] invalidate]; [timers removeObjectForKey:k]; return nil; };

  o[@"app.info"] = ^id(Args *a) {
    NSString *(^dir)(NSSearchPathDirectory) = ^(NSSearchPathDirectory d) { return NSSearchPathForDirectoriesInDomains(d, NSUserDomainMask, YES).firstObject ?: @""; };
    NSMutableDictionary *env = [NSMutableDictionary dictionary];
    if (Launch.test) for (NSString *k in NSProcessInfo.processInfo.environment) if ([k hasPrefix:@"DRIFT"]) env[k] = NSProcessInfo.processInfo.environment[k];
    return @{
      @"version" : NSBundle.mainBundle.infoDictionary[@"CFBundleShortVersionString"] ?: @"1.0", @"chrome" : Launch.chromium, @"pid" : @(getpid()), @"argv" : @[ @"drift" ], @"env" : env,
      @"execPath" : NSBundle.mainBundle.executablePath, @"resources" : Launch.resources, @"bundle" : NSBundle.mainBundle.bundlePath, @"home" : NSHomeDirectory(), @"temp" : NSTemporaryDirectory(),
      @"userData" : Launch.dataDir, @"downloads" : dir(NSDownloadsDirectory), @"desktop" : dir(NSDesktopDirectory), @"macos" : NSProcessInfo.processInfo.operatingSystemVersionString, @"test" : @(Launch.test), @"check" : @(Launch.check),
    };
  };
  o[@"app.quit"] = ^id(Args *a) { dispatch_async(dispatch_get_main_queue(), ^{ Tell(@"app.quitting", nil); [NSApp terminate:nil]; }); return nil; };
  o[@"app.exit"] = ^id(Args *a) { fflush(NULL); _exit((int)[a num:@"code"]); }; // at once: the engine's own way out can wait for this very call
  o[@"app.focus"] = ^id(Args *a) { [NSApp activateIgnoringOtherApps:YES]; return nil; };
  o[@"app.isDefault"] = ^id(Args *a) {
    NSURL *app = [NSWorkspace.sharedWorkspace URLForApplicationToOpenURL:[NSURL URLWithString:@"https://example.com"]];
    return @([app.URLByStandardizingPath isEqual:NSBundle.mainBundle.bundleURL.URLByStandardizingPath]);
  };
  o[@"app.setDefault"] = ^id(Args *a) {
    [NSWorkspace.sharedWorkspace setDefaultApplicationAtURL:NSBundle.mainBundle.bundleURL toOpenURLsWithScheme:[a str:@"scheme"] completionHandler:^(NSError *e) { if (e) Log(@"default browser: %@", e.localizedDescription); }];
    return nil;
  };
  o[@"clipboard.read"] = ^id(Args *a) { return [NSPasteboard.generalPasteboard stringForType:NSPasteboardTypeString] ?: @""; };
  o[@"clipboard.write"] = ^id(Args *a) { [NSPasteboard.generalPasteboard clearContents]; if ([a str:@"text"].length) [NSPasteboard.generalPasteboard setString:[a str:@"text"] forType:NSPasteboardTypeString]; return nil; };
  o[@"shell.open"] = ^id(Args *a) { NSURL *u = [NSURL URLWithString:[a str:@"url"]]; if (u && !u.isFileURL) [NSWorkspace.sharedWorkspace openURL:u]; return nil; };
  o[@"shell.openPath"] = ^id(Args *a) { return [NSWorkspace.sharedWorkspace openURL:[NSURL fileURLWithPath:[a str:@"path"]]] ? @"" : @"could not open"; };
  o[@"shell.reveal"] = ^id(Args *a) { [NSWorkspace.sharedWorkspace activateFileViewerSelectingURLs:@[ [NSURL fileURLWithPath:[a str:@"path"]] ]]; return nil; };
  o[@"screen.cursor"] = ^id(Args *a) { NSPoint p = TopLeft(NSEvent.mouseLocation); return @{ @"x" : @(p.x), @"y" : @(p.y) }; };
  o[@"screen.all"] = ^id(Args *a) {
    NSMutableArray *out = [NSMutableArray array];
    for (NSScreen *s in NSScreen.screens) {
      NSDictionary *(^r)(NSRect) = ^(NSRect f) { NSPoint p = TopLeft(NSMakePoint(NSMinX(f), NSMaxY(f))); return @{ @"x" : @(p.x), @"y" : @(p.y), @"width" : @(f.size.width), @"height" : @(f.size.height) }; };
      [out addObject:@{ @"bounds" : r(s.frame), @"workArea" : r(s.visibleFrame), @"scaleFactor" : @(s.backingScaleFactor) }];
    }
    return out;
  };
  o[@"theme.dark"] = ^id(Args *a) { return @([[NSApp.effectiveAppearance bestMatchFromAppearancesWithNames:@[ NSAppearanceNameAqua, NSAppearanceNameDarkAqua ]] isEqual:NSAppearanceNameDarkAqua]); };
  [NSDistributedNotificationCenter.defaultCenter addObserverForName:@"AppleInterfaceThemeChangedNotification" object:nil queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *) { Tell(@"theme", nil); }];
  BOOL (^onBattery)(void) = ^BOOL {
    CFTypeRef info = IOPSCopyPowerSourcesInfo();
    if (!info) return NO;
    CFStringRef kind = IOPSGetProvidingPowerSourceType(info);
    BOOL b = kind && CFEqual(kind, CFSTR(kIOPMBatteryPowerKey));
    CFRelease(info);
    return b;
  };
  o[@"power.battery"] = ^id(Args *a) { return @(onBattery()); };
  static BOOL was = onBattery();
  static BOOL (^check)(void) = [onBattery copy];
  CFRunLoopSourceRef src = IOPSNotificationCreateRunLoopSource([](void *) { BOOL now = check(); if (now != was) { was = now; Tell(@"power", @{ @"battery" : @(now) }); } }, NULL);
  if (src) { CFRunLoopAddSource(CFRunLoopGetMain(), src, kCFRunLoopCommonModes); CFRelease(src); }

  o[@"image.size"] = ^id(Args *a) {
    CGImageSourceRef s = CGImageSourceCreateWithData((__bridge CFDataRef)[a data:@"bytes"], NULL);
    CGImageRef i = s ? CGImageSourceCreateImageAtIndex(s, 0, NULL) : NULL;
    NSDictionary *d = @{ @"width" : @(i ? CGImageGetWidth(i) : 0), @"height" : @(i ? CGImageGetHeight(i) : 0) };
    if (i) CGImageRelease(i);
    if (s) CFRelease(s);
    return d;
  };
  o[@"image.png"] = ^id(Args *a) {
    CGImageSourceRef s = CGImageSourceCreateWithData((__bridge CFDataRef)[a data:@"bytes"], NULL);
    CGImageRef i = s ? CGImageSourceCreateImageAtIndex(s, 0, NULL) : NULL;
    if (s) CFRelease(s);
    if (!i) Fail(@"not a picture");
    size_t w = (size_t)MAX(1, [a num:@"width"]), h = (size_t)MAX(1, [a num:@"height"]);
    CGColorSpaceRef space = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CGContextRef c = CGBitmapContextCreate(NULL, w, h, 8, w * 4, space, (CGBitmapInfo)kCGImageAlphaPremultipliedLast);
    CGColorSpaceRelease(space);
    CGContextSetInterpolationQuality(c, kCGInterpolationHigh);
    CGContextDrawImage(c, CGRectMake(0, 0, w, h), i);
    CGImageRef small = CGBitmapContextCreateImage(c);
    NSMutableData *out = [NSMutableData data];
    CGImageDestinationRef d = CGImageDestinationCreateWithData((__bridge CFMutableDataRef)out, (__bridge CFStringRef)UTTypePNG.identifier, 1, NULL);
    CGImageDestinationAddImage(d, small, NULL);
    CGImageDestinationFinalize(d);
    CFRelease(d); CGImageRelease(small); CGContextRelease(c); CGImageRelease(i);
    return Bytes(out);
  };
}

// ---------------------------------------------------------------- dialogs
static NSAlert *Box(Args *a) {
  NSAlert *box = [NSAlert new];
  box.messageText = [a str:@"message"];
  box.informativeText = [a str:@"detail"];
  if ([[a str:@"type"] isEqual:@"error"]) box.alertStyle = NSAlertStyleCritical;
  NSInteger i = 0, first = (NSInteger)[a num:@"defaultId"], cancel = (NSInteger)[a num:@"cancelId"];
  for (NSString *title in [a obj:@"buttons"]) {
    NSButton *b = [box addButtonWithTitle:title];
    b.tag = i;
    b.keyEquivalent = i == first ? @"\r" : i == cancel ? @"\e" : @"";
    i++;
  }
  if ([a str:@"checkbox"].length) {
    box.showsSuppressionButton = YES;
    box.suppressionButton.title = [a str:@"checkbox"];
    box.suppressionButton.state = [a flag:@"checked"] ? NSControlStateValueOn : NSControlStateValueOff;
  }
  return box;
}
static NSWindow *SheetHost(Args *a) { NSWindow *w = WindowWithId((uint64_t)[a num:@"win"]).window; return w.visible && !w.miniaturized ? w : nil; }
static NSDictionary *Chosen(NSAlert *box, NSModalResponse r, Args *a) {
  return @{ @"response" : @(r >= 0 && r < (NSInteger)box.buttons.count ? r : [a num:@"cancelId"]), @"checked" : @(box.showsSuppressionButton && box.suppressionButton.state == NSControlStateValueOn) };
}
static void SetUpPanel(NSSavePanel *p, Args *a) {
  if ([a str:@"message"].length) p.message = [a str:@"message"];
  if ([a str:@"title"].length) p.title = [a str:@"title"];
  if ([a str:@"button"].length) p.prompt = [a str:@"button"];
  NSString *path = [a str:@"path"];
  BOOL dir = NO;
  if (path.length) {
    [NSFileManager.defaultManager fileExistsAtPath:path isDirectory:&dir];
    p.directoryURL = [NSURL fileURLWithPath:dir ? path : path.stringByDeletingLastPathComponent];
    if (!dir && ![p isKindOfClass:NSOpenPanel.class]) p.nameFieldStringValue = path.lastPathComponent;
  }
  NSMutableArray *types = [NSMutableArray array];
  for (NSString *ext in [a obj:@"filters"]) { UTType *t = [UTType typeWithFilenameExtension:ext]; if (t) [types addObject:t]; }
  if (types.count) p.allowedContentTypes = types;
}
static void InstallDialogs(void) {
  static NSMutableSet *open = [NSMutableSet set];
  AsyncOps()[@"dialog.box"] = ^(Args *a, Done done) {
    id scripted = Launch.test ? Ask(@"test.dialog", a.all) : nil;
    if (scripted) return dispatch_async(dispatch_get_main_queue(), ^{ done(nil, scripted); });
    NSAlert *box = Box(a);
    NSWindow *host = SheetHost(a);
    [open addObject:box];
    void (^finish)(NSModalResponse) = ^(NSModalResponse r) { NSDictionary *d = Chosen(box, r, a); [open removeObject:box]; done(nil, d); };
    if (host) [box beginSheetModalForWindow:host completionHandler:finish];
    else dispatch_async(dispatch_get_main_queue(), ^{ finish([box runModal]); });
  };
  Ops()[@"dialog.boxNow"] = ^id(Args *a) {
    id scripted = Launch.test ? Ask(@"test.dialog", a.all) : nil;
    if (scripted) return scripted;
    NSAlert *box = Box(a);
    return Chosen(box, [box runModal], a);
  };
  AsyncOps()[@"dialog.open"] = ^(Args *a, Done done) {
    NSOpenPanel *p = [NSOpenPanel openPanel];
    NSArray *props = [a obj:@"props"];
    p.canChooseDirectories = [props containsObject:@"openDirectory"];
    p.canChooseFiles = [props containsObject:@"openFile"] || !p.canChooseDirectories;
    p.canCreateDirectories = [props containsObject:@"createDirectory"];
    p.showsHiddenFiles = [props containsObject:@"showHiddenFiles"];
    SetUpPanel(p, a);
    void (^finish)(NSModalResponse) = ^(NSModalResponse r) { done(nil, @{ @"paths" : r == NSModalResponseOK ? [p.URLs valueForKey:@"path"] : @[] }); };
    NSWindow *host = SheetHost(a);
    if (host) [p beginSheetModalForWindow:host completionHandler:finish]; else [p beginWithCompletionHandler:finish];
  };
  AsyncOps()[@"dialog.save"] = ^(Args *a, Done done) {
    NSSavePanel *p = [NSSavePanel savePanel];
    SetUpPanel(p, a);
    p.canCreateDirectories = YES;
    void (^finish)(NSModalResponse) = ^(NSModalResponse r) { done(nil, @{ @"path" : r == NSModalResponseOK ? p.URL.path : @"" }); };
    NSWindow *host = SheetHost(a);
    if (host) [p beginSheetModalForWindow:host completionHandler:finish]; else [p beginWithCompletionHandler:finish];
  };
}

// ---------------------------------------------------------------- menus
@interface MenuTarget : NSObject
@property NSInteger picked;
@property BOOL popup;
@end
@implementation MenuTarget
- (void)pick:(NSMenuItem *)item {
  if (self.popup) self.picked = item.tag;
  else Tell(@"menu", @{ @"id" : @(item.tag) });
}
- (BOOL)validateMenuItem:(NSMenuItem *)item { return [item.representedObject boolValue]; }
@end
static NSDictionary<NSString *, NSArray *> *Roles(void) {
  static NSDictionary *d = @{ // role → title, action, key, modifiers
    @"about" : @[ @"About Drift", @"orderFrontStandardAboutPanel:", @"", @0 ],
    @"hide" : @[ @"Hide Drift", @"hide:", @"h", @(NSEventModifierFlagCommand) ],
    @"hideOthers" : @[ @"Hide Others", @"hideOtherApplications:", @"h", @(NSEventModifierFlagCommand | NSEventModifierFlagOption) ],
    @"unhide" : @[ @"Show All", @"unhideAllApplications:", @"", @0 ],
    @"quit" : @[ @"Quit Drift", @"driftQuit:", @"q", @(NSEventModifierFlagCommand) ],
    @"undo" : @[ @"Undo", @"undo:", @"z", @(NSEventModifierFlagCommand) ],
    @"redo" : @[ @"Redo", @"redo:", @"z", @(NSEventModifierFlagCommand | NSEventModifierFlagShift) ],
    @"cut" : @[ @"Cut", @"cut:", @"x", @(NSEventModifierFlagCommand) ],
    @"copy" : @[ @"Copy", @"copy:", @"c", @(NSEventModifierFlagCommand) ],
    @"paste" : @[ @"Paste", @"paste:", @"v", @(NSEventModifierFlagCommand) ],
    @"pasteAndMatchStyle" : @[ @"Paste and Match Style", @"pasteAndMatchStyle:", @"v", @(NSEventModifierFlagCommand | NSEventModifierFlagShift) ],
    @"selectAll" : @[ @"Select All", @"selectAll:", @"a", @(NSEventModifierFlagCommand) ],
    @"togglefullscreen" : @[ @"Toggle Full Screen", @"toggleFullScreen:", @"f", @(NSEventModifierFlagCommand | NSEventModifierFlagControl) ],
    @"minimize" : @[ @"Minimize", @"performMiniaturize:", @"m", @(NSEventModifierFlagCommand) ],
    @"zoom" : @[ @"Zoom", @"performZoom:", @"", @0 ],
    @"front" : @[ @"Bring All to Front", @"arrangeInFront:", @"", @0 ],
  };
  return d;
}
static void SetKey(NSMenuItem *item, NSString *accel) {
  if (!accel.length) return;
  NSMutableArray<NSString *> *parts = [[accel componentsSeparatedByString:@"+"] mutableCopy];
  NSString *key = parts.lastObject;
  [parts removeLastObject];
  if (!key.length) key = @"+";
  NSEventModifierFlags m = 0;
  for (NSString *raw in parts) {
    NSString *p = raw.lowercaseString;
    if ([@[ @"cmdorctrl", @"commandorcontrol", @"cmd", @"command", @"meta" ] containsObject:p]) m |= NSEventModifierFlagCommand;
    else if ([@[ @"ctrl", @"control" ] containsObject:p]) m |= NSEventModifierFlagControl;
    else if ([@[ @"alt", @"option" ] containsObject:p]) m |= NSEventModifierFlagOption;
    else if ([p isEqual:@"shift"]) m |= NSEventModifierFlagShift;
  }
  NSDictionary *named = @{ @"up" : @(NSUpArrowFunctionKey), @"down" : @(NSDownArrowFunctionKey), @"left" : @(NSLeftArrowFunctionKey), @"right" : @(NSRightArrowFunctionKey), @"tab" : @('\t'), @"escape" : @(0x1b), @"plus" : @('+'), @"space" : @(' '), @"enter" : @('\r'), @"backspace" : @(0x08) };
  NSNumber *n = named[key.lowercaseString];
  // macOS treats "⇧ and [" the same as "[" in a menu, so ⌘[ would run what belongs to ⇧⌘[. It
  // wants the character that's really typed: {
  NSString *shifted = m & NSEventModifierFlagShift ? @{ @"[" : @"{", @"]" : @"}", @"=" : @"+", @"-" : @"_", @"\\" : @"|" }[key] : nil;
  if (shifted) { key = shifted; m &= ~NSEventModifierFlagShift; }
  item.keyEquivalent = n ? [NSString stringWithFormat:@"%C", (unichar)n.unsignedShortValue] : key.lowercaseString;
  item.keyEquivalentModifierMask = m;
}
static NSMenu *Build(NSArray *items, NSString *title, MenuTarget *target) {
  NSMenu *m = [[NSMenu alloc] initWithTitle:title ?: @""];
  for (NSDictionary *it in items) {
    NSString *role = it[@"role"], *type = it[@"type"], *label = it[@"label"];
    if ([type isEqual:@"separator"]) { [m addItem:NSMenuItem.separatorItem]; continue; }
    if ([role isEqual:@"services"]) {
      NSMenuItem *i = [[NSMenuItem alloc] initWithTitle:@"Services" action:nil keyEquivalent:@""];
      i.submenu = [[NSMenu alloc] initWithTitle:@"Services"];
      NSApp.servicesMenu = i.submenu;
      [m addItem:i];
      continue;
    }
    if ([role isEqual:@"windowMenu"]) {
      NSMenuItem *i = [[NSMenuItem alloc] initWithTitle:@"Window" action:nil keyEquivalent:@""];
      i.submenu = Build(@[ @{ @"role" : @"minimize" }, @{ @"role" : @"zoom" }, @{ @"type" : @"separator" }, @{ @"role" : @"front" } ], @"Window", target);
      NSApp.windowsMenu = i.submenu;
      [m addItem:i];
      continue;
    }
    NSArray *r = role.length ? Roles()[role] : nil;
    NSMenuItem *i;
    if (r) {
      i = [[NSMenuItem alloc] initWithTitle:label.length ? label : r[0] action:NSSelectorFromString(r[1]) keyEquivalent:r[2]];
      i.keyEquivalentModifierMask = [r[3] unsignedIntegerValue];
    } else {
      i = [[NSMenuItem alloc] initWithTitle:label ?: @"" action:it[@"submenu"] ? nil : @selector(pick:) keyEquivalent:@""];
      i.target = it[@"submenu"] ? nil : target;
      i.tag = [it[@"id"] integerValue];
      i.representedObject = it[@"enabled"] ?: @YES;
      if ([it[@"checked"] boolValue]) i.state = NSControlStateValueOn;
      if (it[@"submenu"]) i.submenu = Build(it[@"submenu"], label, target);
    }
    SetKey(i, it[@"accelerator"]);
    if (it[@"visible"] && ![it[@"visible"] boolValue]) { i.hidden = YES; i.allowsKeyEquivalentWhenHidden = YES; }
    [m addItem:i];
  }
  return m;
}
static void InstallMenus(void) {
  static MenuTarget *bar = [MenuTarget new];
  Ops()[@"menu.set"] = ^id(Args *a) { NSApp.mainMenu = Build([a obj:@"items"], @"Drift", bar); return nil; };
  AsyncOps()[@"menu.popup"] = ^(Args *a, Done done) {
    NSArray *items = [a obj:@"items"];
    id scripted = Launch.test ? Ask(@"test.menu", @{ @"items" : items }) : nil;
    if (scripted) return dispatch_async(dispatch_get_main_queue(), ^{ done(nil, @{ @"id" : scripted }); });
    dispatch_async(dispatch_get_main_queue(), ^{
      MenuTarget *t = [MenuTarget new];
      t.popup = YES;
      NSMenu *m = Build(items, @"", t);
      [m popUpMenuPositioningItem:nil atLocation:NSEvent.mouseLocation inView:nil];
      dispatch_async(dispatch_get_main_queue(), ^{ done(nil, @{ @"id" : @(t.picked) }); });
    });
  };
}

void InstallSystemOps(void) {
  InstallFiles();
  InstallCrypto();
  InstallSql();
  InstallRest();
  InstallDialogs();
  InstallMenus();
}
