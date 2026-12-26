// Load the release frontend in an ephemeral WebKit view, with test-only IPC.
// No production binary, Tauri backend, personal library, or language packs are used.
#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

@interface TranslationUI : NSObject <NSApplicationDelegate, WKScriptMessageHandlerWithReply, WKNavigationDelegate>
@property NSWindow *window;
@property WKWebView *webView;
@property NSString *scenario;
@end

@implementation TranslationUI
- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    NSArray *args = NSProcessInfo.processInfo.arguments;
    self.scenario = args.count > 1 ? args[1] : @"normal";
    if (![@[@"normal", @"unavailable", @"compact", @"smoke", @"palette", @"palette-compact"] containsObject:self.scenario]) {
        fprintf(stderr, "Expected normal, unavailable, compact, smoke, palette or palette-compact.\n");
        exit(2);
    }
    NSURL *dist = [NSURL fileURLWithPath:@"dist" isDirectory:YES].absoluteURL;
    NSString *test = [NSString stringWithContentsOfFile:@"tests/translation_ui.js" encoding:NSUTF8StringEncoding error:nil];
    if (!test || ![NSFileManager.defaultManager fileExistsAtPath:@"dist/app.js"]) {
        fprintf(stderr, "Run deno task build before this test.\n");
        exit(2);
    }
    WKWebViewConfiguration *config = [WKWebViewConfiguration new];
    config.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
    [config.preferences setValue:@YES forKey:@"allowFileAccessFromFileURLs"];
    [config.userContentController addScriptMessageHandlerWithReply:self contentWorld:WKContentWorld.pageWorld name:@"translationTest"];
    NSString *source = [NSString stringWithFormat:@"window.stillScenario = '%@';\n%@", self.scenario, test];
    [config.userContentController addUserScript:[[WKUserScript alloc] initWithSource:source
        injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];
    self.webView = [[WKWebView alloc] initWithFrame:NSZeroRect configuration:config];
    self.webView.navigationDelegate = self;
    BOOL narrow = [self.scenario hasSuffix:@"compact"];
    self.window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, narrow ? 960 : 1380, narrow ? 620 : 880)
        styleMask:NSWindowStyleMaskTitled backing:NSBackingStoreBuffered defer:NO];
    self.window.title = @"Still · Reader UI checks";
    self.window.contentView = self.webView;
    [self.window center];
    // A completely occluded window can suspend WebKit animation callbacks.
    [self.window orderFrontRegardless];
    [self.webView loadFileURL:[dist URLByAppendingPathComponent:@"index.html"] allowingReadAccessToURL:dist];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 70 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        fprintf(stderr, "Translation UI check timed out.\n");
        exit(2);
    });
}
- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message
                 replyHandler:(void (^)(id, NSString *))reply {
    if (!message.frameInfo.mainFrame || ![message.body isKindOfClass:NSDictionary.class]) {
        reply(nil, @"Invalid test message.");
        return;
    }
    NSDictionary *body = message.body;
    if ([body[@"type"] isEqual:@"report"]) {
        NSData *report = [NSJSONSerialization dataWithJSONObject:body options:NSJSONWritingSortedKeys error:nil];
        printf("%s\n", [[NSString alloc] initWithData:report encoding:NSUTF8StringEncoding].UTF8String);
        fflush(stdout);
        reply(@YES, nil);
        exit([body[@"ok"] boolValue] ? 0 : 1);
    }
    NSString *name = body[@"snapshot"];
    if (![name isKindOfClass:NSString.class] ||
        [name rangeOfString:@"^[a-z-]+$" options:NSRegularExpressionSearch].location == NSNotFound) {
        reply(nil, @"Invalid snapshot name.");
        return;
    }
    NSString *path = [NSString stringWithFormat:@"artifacts/translation-ui-%@-%@.png", self.scenario, name];
    [self.webView takeSnapshotWithConfiguration:nil completionHandler:^(NSImage *image, NSError *error) {
        NSBitmapImageRep *bitmap = image ? [NSBitmapImageRep imageRepWithData:image.TIFFRepresentation] : nil;
        NSData *png = [bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
        if (![png writeToFile:path atomically:YES]) {
            reply(nil, error.localizedDescription ?: @"Could not write test snapshot.");
            return;
        }
        reply(path, nil);
    }];
}
- (void)webView:(WKWebView *)view didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    fprintf(stderr, "Cannot load the frontend: %s\n", error.localizedDescription.UTF8String);
    exit(2);
}
@end

int main(void) {
    @autoreleasepool {
        NSApplication *app = NSApplication.sharedApplication;
        [app setActivationPolicy:NSApplicationActivationPolicyAccessory];
        TranslationUI *test = [TranslationUI new];
        app.delegate = test;
        [app run];
    }
    return 0;
}
