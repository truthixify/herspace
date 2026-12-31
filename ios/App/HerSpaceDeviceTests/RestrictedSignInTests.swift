#if !DEBUG
import AuthenticationServices
import Network
import XCTest

final class RestrictedSignInTests: XCTestCase {
    func testOnlyAnExactSessionCallbackCanDeliverAReply() throws {
        let origin = "https://links.herspace.invalid"
        let callback = try XCTUnwrap(SignInCallback(linkOrigin: origin))
        for invalid in ["", "http://links.herspace.invalid", origin + "/", origin + ":443",
                        origin + "?q", origin + "#x", "https://user@links.herspace.invalid"] {
            XCTAssertNil(SignInCallback(linkOrigin: invalid))
        }
        let reply = String(repeating: "a", count: 41) + "-_"
        #if HERSPACE_RESTRICTED_AUTH
        let base = "xyz.herspace.app.auth:/identity/return"
        let other = origin + "/identity/return"
        #else
        let base = origin + "/identity/return"
        let other = "xyz.herspace.app.auth:/identity/return"
        #endif
        let correct = try XCTUnwrap(URL(string: base + "#" + reply))
        XCTAssertEqual(callback.result(correct, nil), .returned(reply))
        for invalid in [
            other + "#" + reply, "herspace://app/today#" + reply,
            "https://links.herspace.invalid.other/identity/return#" + reply,
            "https://links.herspace.invalid@other.invalid/identity/return#" + reply,
            "https://links.herspace.invalid:443/identity/return#" + reply,
            origin + "/other/../identity/return#" + reply,
            "xyz.herspace.app.auth://other/identity/return#" + reply,
            "xyz.herspace.app.auth:/other/../identity/return#" + reply,
            base + "?reply=" + reply, base + "?other#" + reply,
            base + "#" + reply + "x", base + "#" + reply.dropLast(),
            base + "#" + reply + "#", base + "#box-" + reply,
            base + "#%61" + reply.dropFirst(), base
        ] {
            XCTAssertEqual(callback.result(URL(string: String(invalid)), nil), .failed)
        }
        XCTAssertEqual(callback.result(nil, nil), .failed)
        XCTAssertEqual(callback.result(correct, URLError(.timedOut)), .failed)
        XCTAssertEqual(callback.result(nil, ASWebAuthenticationSessionError(.canceledLogin)), .cancelled)
    }

    #if HERSPACE_RESTRICTED_AUTH && targetEnvironment(simulator)
    @MainActor
    func testSystemBrowserDeliversTheFragmentToItsOwnSession() async throws {
        let window = try XCTUnwrap(UIApplication.shared.connectedScenes
            .compactMap { $0 as? UIWindowScene }
            .flatMap(\.windows).first(where: \.isKeyWindow))
        let reply = String(repeating: "Z", count: 41) + "-_"
        let request = "GET /api/identity/open?ticket=test&session=apple "
        let response = [
            "HTTP/1.1 303 See Other",
            "Location: xyz.herspace.app.auth:/identity/return#" + reply,
            "Cache-Control: no-store", "Content-Length: 0", "Connection: close", "", ""
        ].joined(separator: "\r\n")
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: .any)
        let listener = try NWListener(using: parameters)
        defer { listener.cancel() }
        let ready = expectation(description: "Loopback listener started")
        listener.stateUpdateHandler = { state in
            if case .ready = state { ready.fulfill() }
        }
        listener.newConnectionHandler = { connection in
            connection.start(queue: .main)
            connection.receive(minimumIncompleteLength: request.utf8.count, maximumLength: 8192) { data, _, _, _ in
                guard let data else { return connection.cancel() }
                XCTAssertTrue(String(decoding: data, as: UTF8.self).hasPrefix(request))
                connection.send(content: Data(response.utf8), completion: .contentProcessed { _ in
                    connection.cancel()
                })
            }
        }
        listener.start(queue: .main)
        await fulfillment(of: [ready], timeout: 3)
        let port = try XCTUnwrap(listener.port)
        let url = try XCTUnwrap(URL(string: "http://127.0.0.1:\(port.rawValue)/api/identity/open?ticket=test"))
        let returned = expectation(description: "Apple returned to HerSpace")
        let callback = try XCTUnwrap(SignInCallback(linkOrigin: "https://links.herspace.invalid"))
        let browser = HostedSignIn(window: window, callback: callback)
        browser.open(url) { result in
            XCTAssertEqual(result, .returned(reply))
            returned.fulfill()
        }
        await fulfillment(of: [returned], timeout: 12)
        withExtendedLifetime(browser) {}
    }
    #endif
}
#endif
