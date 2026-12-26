// Standalone native WKWebView integration harness; never opens a Tauri process or library.
// Setup: deno task build
// Run:   tests/run_math_webkit.sh
// Check: tests/run_math_webkit.sh --exit --theme dark --section prime --snapshot /tmp/still-math.png
// Translation reader fixtures: tests/run_math_webkit.sh --translation --exit
// Reader link dispatch and keyboard checks: tests/run_math_webkit.sh --links --exit
// Missing article fixture: curl --fail --location https://susam.net/msc-maths.html -o artifacts/math-original.html
// Objective-C avoids requiring a matching Swift compiler and SDK installation.

#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

@interface MathHarness : NSObject <NSApplicationDelegate, WKScriptMessageHandler, WKNavigationDelegate>
@property NSWindow *window;
@property WKWebView *webView;
@property NSURL *projectRoot;
@property NSArray<NSString *> *arguments;
@property BOOL receivedReport;
@property BOOL finished;
@end

@implementation MathHarness
- (NSString *)option:(NSString *)name {
    NSUInteger index = [self.arguments indexOfObject:name];
    return index != NSNotFound && index + 1 < self.arguments.count ? self.arguments[index + 1] : nil;
}
- (void)log:(NSString *)message {
    puts(message.UTF8String);
    fflush(stdout);
}
- (void)finish:(int)code {
    if (self.finished) return;
    self.finished = YES;
    if ([self.arguments containsObject:@"--exit"] || code != 0) exit(code);
}
- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    NSString *root = [self option:@"--root"] ?: NSFileManager.defaultManager.currentDirectoryPath;
    self.projectRoot = [NSURL fileURLWithPath:root isDirectory:YES].URLByStandardizingPath;
    BOOL translation = [self.arguments containsObject:@"--translation"];
    BOOL links = [self.arguments containsObject:@"--links"];
    NSString *page = links ? @"tests/reader_links.html" : translation ? @"tests/reader_translation.html" : @"tests/reader_math.html";
    NSString *fixture = links ? @"tests/reader_links.js" : translation ? @"dist/articleTranslation.js" : @"artifacts/math-original.html";
    for (NSString *relative in @[page, @"dist/reader.js", @"dist/math.js", fixture]) {
        if (![NSFileManager.defaultManager fileExistsAtPath:[self.projectRoot URLByAppendingPathComponent:relative].path]) {
            [self log:[NSString stringWithFormat:@"STILL_MATH_ERROR Missing %@. Build dist and provide the article fixture.", relative]];
            exit(2);
        }
    }
    WKWebViewConfiguration *config = [WKWebViewConfiguration new];
    config.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
    // This test-only file page imports local ES modules and fetches the local fixture.
    // Read access is scoped to projectRoot below; the production iframe sandbox stays intact.
    [config.preferences setValue:@YES forKey:@"allowFileAccessFromFileURLs"];
    [config.userContentController addScriptMessageHandler:self name:@"stillMath"];
    self.webView = [[WKWebView alloc] initWithFrame:NSZeroRect configuration:config];
    self.webView.navigationDelegate = self;
    if (@available(macOS 13.3, *)) self.webView.inspectable = YES;
    self.window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 1040, 940)
        styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable
        backing:NSBackingStoreBuffered defer:NO];
    self.window.title = links ? @"Still · Reader link checks" : translation ? @"Still · Reader translation checks" : @"Still · Native WebKit math checks";
    self.window.contentView = self.webView;
    [self.window center];
    [self.window makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
    NSURLComponents *url = [NSURLComponents componentsWithURL:[self.projectRoot URLByAppendingPathComponent:page] resolvingAgainstBaseURL:NO];
    url.queryItems = @[
        [NSURLQueryItem queryItemWithName:@"theme" value:[self option:@"--theme"] ?: @"light"],
        [NSURLQueryItem queryItemWithName:@"section" value:[self option:@"--section"] ?: @"top"],
        [NSURLQueryItem queryItemWithName:@"fixture" value:[self.arguments containsObject:@"--fixture"] ? @"true" : @"false"]
    ];
    [self.webView loadFileURL:url.URL allowingReadAccessToURL:self.projectRoot];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 40 * NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        if (self.receivedReport) return;
        [self log:@"STILL_MATH_ERROR Timed out waiting for the JavaScript self-test report."];
        [self finish:2];
    });
}
- (void)userContentController:(WKUserContentController *)controller didReceiveScriptMessage:(WKScriptMessage *)message {
    if (!message.frameInfo.mainFrame || ![message.body isKindOfClass:NSDictionary.class]) return;
    NSDictionary *report = message.body;
    if ([self.arguments containsObject:@"--links"] && [report[@"type"] isEqual:@"enter"]) {
        // KeyboardEvents constructed in JavaScript don't activate a link.
        // Deliver Return only to the test window, never to the system event queue.
        for (NSNumber *type in @[@(NSEventTypeKeyDown), @(NSEventTypeKeyUp)]) {
            NSEvent *key = [NSEvent keyEventWithType:type.unsignedIntegerValue
                location:NSZeroPoint modifierFlags:0 timestamp:NSProcessInfo.processInfo.systemUptime
                windowNumber:self.window.windowNumber context:nil characters:@"\r"
                charactersIgnoringModifiers:@"\r" isARepeat:NO keyCode:36];
            [self.window sendEvent:key];
        }
        return;
    }
    if (![report[@"type"] isEqual:@"report"]) return;
    NSData *data = [NSJSONSerialization dataWithJSONObject:report options:NSJSONWritingSortedKeys error:nil];
    if (!data) return;
    self.receivedReport = YES;
    NSString *tag = [self.arguments containsObject:@"--links"] ? @"STILL_LINK_REPORT " : [self.arguments containsObject:@"--translation"] ? @"STILL_TRANSLATION_REPORT " : @"STILL_MATH_REPORT ";
    [self log:[tag stringByAppendingString:[[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding]]];
    int code = [report[@"ok"] boolValue] ? 0 : 1;
    NSString *snapshot = [self option:@"--snapshot"];
    if (!snapshot) { [self finish:code]; return; }
    [self.webView takeSnapshotWithConfiguration:nil completionHandler:^(NSImage *image, NSError *error) {
        NSBitmapImageRep *bitmap = image ? [NSBitmapImageRep imageRepWithData:image.TIFFRepresentation] : nil;
        NSData *png = [bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
        NSError *writeError = nil;
        if (!png || ![png writeToFile:snapshot options:NSDataWritingAtomic error:&writeError]) {
            [self log:[NSString stringWithFormat:@"STILL_MATH_ERROR Snapshot failed: %@", error ?: writeError ?: @"no image"]];
            [self finish:2];
            return;
        }
        [self log:[@"STILL_MATH_SNAPSHOT " stringByAppendingString:snapshot]];
        [self finish:code];
    }];
}
- (void)webView:(WKWebView *)webView decidePolicyForNavigationAction:(WKNavigationAction *)action
        decisionHandler:(void (^)(WKNavigationActionPolicy))decide {
    // A missed interception in the regression fixture must never contact the publisher.
    if (!action.request.URL.isFileURL &&
            ![action.request.URL.scheme isEqualToString:@"about"]) {
        decide(WKNavigationActionPolicyCancel);
        [self log:@"STILL_LINK_ERROR Reader attempted to navigate a test frame."];
        [self finish:1];
        return;
    }
    decide(WKNavigationActionPolicyAllow);
}
- (void)webView:(WKWebView *)webView didFailNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    [self log:[@"STILL_MATH_ERROR " stringByAppendingString:error.localizedDescription]];
    [self finish:2];
}
- (void)webView:(WKWebView *)webView didFailProvisionalNavigation:(WKNavigation *)navigation withError:(NSError *)error {
    [self log:[@"STILL_MATH_ERROR " stringByAppendingString:error.localizedDescription]];
    [self finish:2];
}
- (BOOL)applicationShouldTerminateAfterLastWindowClosed:(NSApplication *)sender { return YES; }
@end

int main(int argc, const char *argv[]) {
    @autoreleasepool {
        NSApplication *app = NSApplication.sharedApplication;
        [app setActivationPolicy:NSApplicationActivationPolicyRegular];
        MathHarness *harness = [MathHarness new];
        harness.arguments = NSProcessInfo.processInfo.arguments;
        app.delegate = harness;
        [app run];
    }
    return 0;
}
