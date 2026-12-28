import type { DatabaseSync } from 'node:sqlite';
import { p256, keyStamp, type Channel } from './target.js';

export function createDeliveryTables(db: DatabaseSync) {
  db.exec(`
 CREATE TABLE IF NOT EXISTS delivery_channels(
   channel TEXT PRIMARY KEY CHECK(channel IN('apns','fcm','web-push')),stamp TEXT NOT NULL,checked INTEGER NOT NULL,application_key TEXT
 ) STRICT;
 CREATE TABLE IF NOT EXISTS delivery_devices(
   device TEXT PRIMARY KEY REFERENCES managed_devices(id) ON DELETE CASCADE,
   version INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN('enabled','off','lost')),
   address BLOB,hash TEXT UNIQUE,since INTEGER NOT NULL,changed INTEGER NOT NULL,due INTEGER NOT NULL,
   lease TEXT,until INTEGER NOT NULL DEFAULT 0,failures INTEGER NOT NULL DEFAULT 0,
   CHECK((status='enabled')=(address IS NOT NULL)),CHECK((address IS NULL)=(hash IS NULL))
 ) STRICT;
 CREATE INDEX IF NOT EXISTS pending_delivery ON delivery_devices(status,due,until);
 CREATE TABLE IF NOT EXISTS delivery_receipts(
   device TEXT NOT NULL REFERENCES delivery_devices(device) ON DELETE CASCADE,marker TEXT NOT NULL,revision INTEGER NOT NULL,
   version INTEGER NOT NULL,ref TEXT UNIQUE NOT NULL,due INTEGER NOT NULL,expires INTEGER NOT NULL,
   status TEXT NOT NULL CHECK(status IN('local','pending','accepted','expired','failed','unknown','lost','retry')),
   attempts INTEGER NOT NULL DEFAULT 0,retry INTEGER,dispatched INTEGER,answered INTEGER,observed INTEGER,tapped INTEGER,
   PRIMARY KEY(device,marker)
 ) STRICT;
 CREATE INDEX IF NOT EXISTS receipt_expiry ON delivery_receipts(expires);
 CREATE TRIGGER IF NOT EXISTS newly_paired_delivery AFTER INSERT ON managed_devices BEGIN
   UPDATE delivery_devices SET due=0,lease=NULL,until=0 WHERE status='enabled' AND
    device IN (SELECT id FROM managed_devices WHERE environment=NEW.environment AND revoked IS NULL);
 END;
 CREATE TRIGGER IF NOT EXISTS notify_revoked_delivery AFTER UPDATE OF revoked ON managed_devices
 WHEN NEW.revoked IS NOT NULL AND OLD.revoked IS NULL BEGIN
   UPDATE delivery_devices SET due=0,lease=NULL,until=0 WHERE status='enabled' AND
    device IN (SELECT id FROM managed_devices WHERE environment=NEW.environment AND revoked IS NULL);
 END;
 CREATE TRIGGER IF NOT EXISTS stop_device_delivery AFTER UPDATE OF revoked,digest ON managed_devices
 WHEN NEW.revoked IS NOT NULL OR NEW.digest IS NULL BEGIN
   DELETE FROM delivery_devices WHERE device=NEW.id;
 END;
 CREATE TRIGGER IF NOT EXISTS stop_owner_delivery AFTER UPDATE OF status ON allocations
 WHEN NEW.status<>'ready' BEGIN
   DELETE FROM delivery_devices WHERE device IN (SELECT id FROM managed_devices WHERE environment=NEW.environment);
 END;`);
}

export function invalidateDelivery(db: DatabaseSync, environment: string) {
  db.prepare(
    `UPDATE delivery_devices SET due=0,lease=NULL,until=0,failures=0
 WHERE status='enabled' AND device IN (SELECT id FROM managed_devices WHERE environment=?)`,
  ).run(environment);
}
export function pruneDelivery(db: DatabaseSync) {
  const now = Date.now();
  db.prepare('DELETE FROM delivery_receipts WHERE expires<?').run(now - 7 * 86400000);
  db.prepare(
    `DELETE FROM delivery_devices WHERE device IN(SELECT id FROM managed_devices
 WHERE revoked IS NOT NULL OR digest IS NULL OR expires<=?)`,
  ).run(now);
}

export function recordChannel(
  db: DatabaseSync,
  key: Buffer,
  channel: Channel,
  applicationKey: string | null = null,
) {
  if (channel === 'web-push') p256.parse(applicationKey);
  db.prepare(
    `INSERT INTO delivery_channels VALUES(?,?,?,?)
 ON CONFLICT(channel) DO UPDATE SET stamp=excluded.stamp,checked=excluded.checked,application_key=excluded.application_key`,
  ).run(
    channel,
    keyStamp(key, 'channel|' + channel + '|' + applicationKey),
    Date.now(),
    applicationKey,
  );
}
