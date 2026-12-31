import SwiftUI
import Capacitor

@main
struct CapacitorApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) var appDelegate

    var body: some Scene {
        WindowGroup {
            OpeningScreen()
                .onOpenURL { url in
                    SceneDelegateProxy.shared.handle(openURL: url)
                }
                .onContinueUserActivity(NSUserActivityTypeBrowsingWeb) { activity in
                    #if !DEBUG && !HERSPACE_RESTRICTED_AUTH
                    if let url = activity.webpageURL, HerSpaceDevice.current?.receiveUniversalLink(url) == true {
                        return
                    }
                    #endif
                    SceneDelegateProxy.shared.handle(userActivity: activity)
                }
        }
    }
}
