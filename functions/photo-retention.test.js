"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const { test } = require("node:test");
const vm = require("node:vm");

const assetId = "a".repeat(32);
const tag = "party_media_retention_v1";
const now = 1_800_000_000_000;
const ninetySixHours = 96 * 60 * 60_000;
const stamp = value => ({ toMillis: () => value });
const asset = {
  asset_id: assetId,
  public_id: "photo-wall-00000000-0000-0000-0000-000000000001",
  type: "authenticated",
  resource_type: "image",
  created_at: new Date(now - ninetySixHours).toISOString(),
  version: (now - ninetySixHours) / 1000,
  bytes: 8,
  format: "png",
  tags: [tag],
};

function loadServices(result) {
  const module = { exports: {} };
  vm.runInNewContext(fs.readFileSync(__dirname + "/photo-services.js", "utf8"), {
    require, module, URLSearchParams, AbortSignal,
    fetch: async url => {
      const query = new URL(url).searchParams;
      assert.deepEqual(query.getAll("asset_ids[]"), [assetId]);
      assert.equal(query.has("asset_ids"), false);
      return { ok: true, json: async () => result };
    },
  });
  return module.exports;
}

test("Cloudinary lookups encode the asset ID as an array and only accept exact results", async () => {
  assert.equal(await loadServices({ resources: [asset] }).cloudAsset({}, assetId), asset);
  assert.equal(await loadServices({ resources: [] }).cloudAsset({}, assetId), undefined);
  await assert.rejects(
    loadServices({ resources: [{ ...asset, asset_id: "b".repeat(32) }] }).cloudAsset({}, assetId),
    /unexpected asset lookup result/,
  );
  await assert.rejects(loadServices({}).cloudAsset({}, assetId), /unexpected asset lookup result/);
});

function workerFixture({ enabled = true, deleteAt = now, verified = true, disappears = true } = {}) {
  const calls = [];
  const job = {
    asset, state: "verified", deleteAfter: stamp(deleteAt), driveId: "drive-id", sha256: "original-hash",
  };
  let destroyed = false;
  const doc = { data: () => job, ref: { update: async ({ state }) => calls.push(state || "deferred") } };
  const services = {
    RETENTION_TAG: tag,
    cloudAsset: async () => destroyed && disappears ? undefined : asset,
    fetchOriginal: async () => ({ sha256: "original-hash" }),
    checkFolder: async () => calls.push("folder checked"),
    verifyMaster: async () => {
      calls.push("master checked");
      if (!verified) throw new Error("Backup verification failed");
    },
    destroyAsset: async () => { calls.push("destroy requested"); destroyed = true; },
  };
  const context = {
    exports: {},
    Date: class extends Date { static now() { return now; } },
    process: { env: { PHOTO_RETENTION_DELETE_ENABLED: String(enabled) } },
    require: name => ({
      "firebase-functions/v2/scheduler": { onSchedule: (_, run) => run },
      "firebase-admin/firestore": { FieldValue: { delete() {} }, Timestamp: { now: () => stamp(now), fromMillis: stamp } },
      "./photo-services": services,
    })[name],
  };
  vm.runInNewContext(
    fs.readFileSync(__dirname + "/photo-retention.js", "utf8") + "\nexports.processJob = processJob;",
    context,
  );
  return { calls, run: () => context.exports.processJob(doc, {}, {}) };
}

test("an original is held until the full 96 hours elapse", async () => {
  const fixture = workerFixture({ deleteAt: now + 1 });
  await fixture.run();
  assert.deepEqual(fixture.calls, []);
});

test("backup-only mode defers deletion", async () => {
  const fixture = workerFixture({ enabled: false });
  await fixture.run();
  assert.deepEqual(fixture.calls, ["deferred"]);
});

test("a failed private Drive recheck blocks deletion", async () => {
  const fixture = workerFixture({ verified: false });
  await assert.rejects(fixture.run(), /Backup verification failed/);
  assert.deepEqual(fixture.calls, ["folder checked", "master checked"]);
});

test("a verified backup allows cleanup at 96 hours and confirms removal", async () => {
  const fixture = workerFixture();
  await fixture.run();
  assert.deepEqual(fixture.calls, ["folder checked", "master checked", "deleting", "destroy requested", "deleted"]);
});

test("a reported deletion with the source still present remains retryable", async () => {
  const fixture = workerFixture({ disappears: false });
  await assert.rejects(fixture.run(), /still present/);
  assert.deepEqual(fixture.calls, ["folder checked", "master checked", "deleting", "destroy requested"]);
});

test("Cloudinary deletion uses Basic auth and only one immutable asset ID", async () => {
  const credentials = { headers: { Authorization: "Basic test-value" } };
  const module = { exports: {} };
  let result = { deleted: { [assetId]: "deleted" }, partial: false };
  let requests = 0;
  vm.runInNewContext(fs.readFileSync(__dirname + "/photo-services.js", "utf8"), {
    require, module, URLSearchParams, AbortSignal,
    fetch: async (url, options) => {
      requests++;
      assert.match(url, /\/v1_1\/[^/]+\/resources$/);
      assert.equal(options.method, "DELETE");
      assert.equal(options.headers.Authorization, credentials.headers.Authorization);
      assert.deepEqual([...options.body], [["asset_ids[]", assetId]]);
      return { ok: true, json: async () => result };
    },
  });
  const { destroyAsset } = module.exports;
  await destroyAsset(credentials, asset);
  result = { deleted: { [assetId]: "not_found" } };
  await destroyAsset(credentials, asset);
  result = { deleted: { ["b".repeat(32)]: "deleted" } };
  await assert.rejects(destroyAsset(credentials, asset), /requested asset/);
  result = { deleted: { [assetId]: "deleted" }, partial: true };
  await assert.rejects(destroyAsset(credentials, asset), /requested asset/);
  await assert.rejects(destroyAsset(credentials, { asset_id: "" }), /Invalid Cloudinary asset ID/);
  assert.equal(requests, 4);
});

test("absence requires confirmation by the exact authenticated public ID", async () => {
  const module = { exports: {} };
  let detail = { status: 404, body: { error: { message: "Resource not found" } } };
  let lookupError = "Illegal ids given";
  const requests = [];
  vm.runInNewContext(fs.readFileSync(__dirname + "/photo-services.js", "utf8"), {
    require, module, URLSearchParams, AbortSignal,
    fetch: async url => {
      requests.push(new URL(url).pathname);
      const response = url.includes("/by_asset_ids?")
        ? { status: 400, body: { error: { message: lookupError } } } : detail;
      return { ok: response.status === 200, status: response.status, json: async () => response.body };
    },
  });
  const { cloudAsset } = module.exports;
  assert.equal(await cloudAsset({}, assetId, asset), undefined);
  assert.ok(requests[1].endsWith("/resources/image/authenticated/" + asset.public_id));

  detail = { status: 200, body: asset };
  assert.equal(await cloudAsset({}, assetId, asset), asset);
  detail = { status: 200, body: { ...asset, asset_id: "b".repeat(32) } };
  await assert.rejects(cloudAsset({}, assetId, asset), /did not confirm the requested asset/);

  lookupError = "Bad request";
  const before = requests.length;
  await assert.rejects(cloudAsset({}, assetId, asset), /HTTP 400/);
  assert.equal(requests.length, before + 1);
});
