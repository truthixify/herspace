import UIKit
import UserNotifications

class SceneDelegate: UIResponder, UIWindowSceneDelegate {
    static var pendingUpdate: UNNotificationResponse?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options connectionOptions: UIScene.ConnectionOptions) {
        guard let response = connectionOptions.notificationResponse,
              response.notification.request.trigger is UNPushNotificationTrigger else { return }
        if let bridge = HerSpaceDevice.current {
            bridge.didReceive(response: response)
        } else {
            Self.pendingUpdate = response
        }
    }
}
