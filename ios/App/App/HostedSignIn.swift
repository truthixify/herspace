#if !DEBUG
import AuthenticationServices
import Foundation

struct SignInCallback {
    enum Result: Equatable {
        case returned(String)
        case cancelled
        case failed
    }

    static let path = "/identity/return"
    #if HERSPACE_RESTRICTED_AUTH
    static let scheme = "xyz.herspace.app.auth"
    #endif
    let host: String
    private let target: String

    init?(linkOrigin: String) {
        guard let url = URL(string: linkOrigin), let host = url.host,
              !host.isEmpty, linkOrigin == "https://" + host else { return nil }
        self.host = host
        #if HERSPACE_RESTRICTED_AUTH
        target = Self.scheme + ":" + Self.path
        #else
        target = linkOrigin + Self.path
        #endif
    }

    func result(_ url: URL?, _ error: Error?) -> Result {
        if let error = error as? ASWebAuthenticationSessionError, error.code == .canceledLogin {
            return .cancelled
        }
        guard error == nil, let url, let reply = url.fragment, reply.utf8.count == 43,
              reply.range(of: "^[a-zA-Z0-9_-]{43}$", options: .regularExpression) != nil,
              url.absoluteString == target + "#" + reply else { return .failed }
        return .returned(reply)
    }
}

#if canImport(UIKit)
import UIKit

@MainActor
final class HostedSignIn: NSObject, ASWebAuthenticationPresentationContextProviding {
    private var session: ASWebAuthenticationSession?
    private let window: UIWindow
    private let callback: SignInCallback
    private var completion: ((SignInCallback.Result) -> Void)?

    init(window: UIWindow, callback: SignInCallback) {
        self.window = window
        self.callback = callback
    }

    func presentationAnchor(for session: ASWebAuthenticationSession) -> ASPresentationAnchor {
        window
    }

    private func finish(_ result: SignInCallback.Result, dismiss: Bool = false) {
        guard let completion else { return }
        self.completion = nil
        let browser = session
        session = nil
        if dismiss { browser?.cancel() }
        completion(result)
    }

    #if !HERSPACE_RESTRICTED_AUTH
    // Before iOS 17.4 verified HTTPS callbacks arrive via the originating app's universal link.
    func receiveUniversalLink(_ url: URL) -> Bool {
        if #available(iOS 17.4, *) { return false }
        let result = callback.result(url, nil)
        guard session != nil, case .returned = result else { return false }
        finish(result, dismiss: true)
        return true
    }
    #endif

    func open(_ url: URL, completion: @escaping (SignInCallback.Result) -> Void) {
        guard session == nil else { return completion(.failed) }
        let returned: ASWebAuthenticationSession.CompletionHandler = { [weak self] url, error in
            DispatchQueue.main.async {
                guard let self else { return }
                self.finish(self.callback.result(url, error))
            }
        }
        let browser: ASWebAuthenticationSession
        #if HERSPACE_RESTRICTED_AUTH
        guard let start = URL(string: url.absoluteString + "&session=apple") else {
            return completion(.failed)
        }
        if #available(iOS 17.4, *) {
            browser = ASWebAuthenticationSession(url: start, callback: .customScheme(SignInCallback.scheme), completionHandler: returned)
        } else {
            browser = ASWebAuthenticationSession(url: start, callbackURLScheme: SignInCallback.scheme, completionHandler: returned)
        }
        #else
        if #available(iOS 17.4, *) {
            browser = ASWebAuthenticationSession(url: url, callback: .https(host: callback.host, path: SignInCallback.path), completionHandler: returned)
        } else {
            browser = ASWebAuthenticationSession(url: url, callbackURLScheme: nil, completionHandler: returned)
        }
        #endif
        browser.presentationContextProvider = self
        browser.prefersEphemeralWebBrowserSession = true
        self.completion = completion
        session = browser
        if !browser.start() { finish(.failed) }
    }
}
#endif
#endif
