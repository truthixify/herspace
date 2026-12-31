import UIKit

struct CopyOwner: Equatable {
    let origin: String
    let scope: UUID
    let deviceId: UUID

    private struct Grant: Decodable {
        let origin: String
        let scope: UUID
        let deviceId: UUID
        let expiresAt: String
        let token: String
    }

    static func current(_ session: String?, approved: Set<String>) -> CopyOwner? {
        guard let session, let grant = try? JSONDecoder().decode(Grant.self, from: Data(session.utf8)),
              grant.token.range(of: #"^[A-Za-z0-9_-]{43}\z"#, options: .regularExpression) != nil
        else { return nil }
        let allowed = approved.contains(grant.origin) &&
            grant.origin.range(of: #"^https://[a-z0-9.-]+\.[a-z]{2,}\z"#, options: .regularExpression) != nil
        #if DEBUG
        let local = Bundle.main.bundleIdentifier == "xyz.herspace.app.development" &&
            grant.origin == "http://127.0.0.1:8096"
        guard allowed || local else { return nil }
        #else
        guard allowed else { return nil }
        #endif
        let stamp = ISO8601DateFormatter()
        stamp.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        guard let expires = stamp.date(from: grant.expiresAt) ?? ISO8601DateFormatter().date(from: grant.expiresAt),
              expires > Date() else { return nil }
        return CopyOwner(origin: grant.origin, scope: grant.scope, deviceId: grant.deviceId)
    }
}

final class CopyPicker: NSObject, UIDocumentPickerDelegate, UIAdaptivePresentationControllerDelegate {
    typealias Completion = (Result<Bool, Error>) -> Void
    private let queue = DispatchQueue(label: "xyz.herspace.private-copy", qos: .userInitiated)
    private var file: PrivateCopy?
    private var active: UUID?
    private var picker: UIDocumentPickerViewController?
    private var completion: Completion?
    private let folder: URL
    private var source: CopyOwner?
    var owner: () -> CopyOwner? = { nil }
    private func readable() -> Bool {
        guard let source else { return false }
        return source == owner()
    }

    func sessionChanged(to current: CopyOwner?, cleaned: @escaping (Bool) -> Void) {
        guard current == nil || (active != nil && source != current) else { return cleaned(true) }
        cancel(cleaned: cleaned)
    }

    init(folder: URL = PrivateCopy.folder) {
        self.folder = folder
        super.init()
        queue.async { try? PrivateCopy.purge(folder) }
    }

    func begin(id: UUID, format: String, bytes: Int, sha256: String, ready: @escaping (Bool) -> Void) {
        guard active == nil, let current = owner() else { return ready(false) }
        source = current
        active = id
        queue.async {
            self.file = try? PrivateCopy(format: format, bytes: bytes, sha256: sha256, folder: self.folder)
            let created = self.file != nil
            DispatchQueue.main.async {
                guard created, self.active == id, self.readable() else {
                    return self.cancel(id: id) { _ in ready(false) }
                }
                ready(true)
            }
        }
    }

    func append(id: UUID, offset: Int, data: String, receipt: @escaping (Int?) -> Void) {
        guard active == id, completion == nil else { return receipt(nil) }
        guard readable() else { return cancel(id: id) { _ in receipt(nil) } }
        queue.async {
            let count = try? self.file?.append(offset: offset, base64: data)
            DispatchQueue.main.async {
                guard let count, self.active == id, self.readable() else {
                    return self.cancel(id: id) { _ in receipt(nil) }
                }
                receipt(count)
            }
        }
    }

    func finish(id: UUID, host: UIViewController?, done: @escaping Completion) {
        guard active == id, completion == nil else { return done(.failure(PrivateCopy.Problem.invalid)) }
        completion = done
        queue.async {
            let url = try? self.file?.checkedURL()
            DispatchQueue.main.async {
                guard self.active == id else { return }
                guard let url, self.readable(), let host, host.viewIfLoaded?.window != nil,
                      host.presentedViewController == nil, !host.isBeingDismissed
                else { return self.end(.failure(PrivateCopy.Problem.unavailable)) }
                let dialog = UIDocumentPickerViewController(forExporting: [url], asCopy: true)
                dialog.delegate = self
                self.picker = dialog
                host.present(dialog, animated: true) { [weak self, weak dialog] in
                    guard let self, let dialog else { return }
                    if self.picker === dialog {
                        dialog.presentationController?.delegate = self
                    } else {
                        dialog.dismiss(animated: false)
                    }
                }
            }
        }
    }

    func cancel(id: UUID? = nil, cleaned: @escaping (Bool) -> Void = { _ in }) {
        guard id == nil || active == id else { return cleaned(true) }
        guard active != nil else {
            queue.async {
                let success = (try? PrivateCopy.purge(self.folder)) != nil
                DispatchQueue.main.async { cleaned(success) }
            }
            return
        }
        picker?.dismiss(animated: false)
        end(.failure(PrivateCopy.Problem.unavailable), cleaned: cleaned)
    }

    private func end(_ result: Result<Bool, Error>, cleaned: @escaping (Bool) -> Void = { _ in }) {
        guard active != nil else { return }
        active = nil
        source = nil
        picker?.delegate = nil
        picker = nil
        let done = completion
        completion = nil
        queue.async {
            let success: Bool
            do {
                try self.file?.discard()
                success = true
            } catch {
                success = false
            }
            self.file = nil
            DispatchQueue.main.async {
                done?(success ? result : .failure(PrivateCopy.Problem.unavailable))
                cleaned(success)
            }
        }
    }

    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        guard controller === picker else { return }
        end(urls.count == 1 && readable() ? .success(true) : .failure(PrivateCopy.Problem.unavailable))
    }

    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        if controller === picker { end(.success(false)) }
    }

    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        if presentationController.presentedViewController === picker { end(.success(false)) }
    }
}
