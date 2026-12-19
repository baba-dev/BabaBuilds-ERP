"""Safety tests for the Node 26 immutable ERP release manager."""
from datetime import datetime, timedelta, timezone
import io
import json
from pathlib import Path
import shutil
import sys
import tempfile
import tarfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "ops" / "erp-release"))
import package as release_package
import promote as release_promote


def tarentry(name, *, type=tarfile.REGTYPE, size=0):
    entry = tarfile.TarInfo(name)
    entry.type = type
    entry.size = size
    return entry


def receipt(clock=None):
    clock = clock or datetime.now(timezone.utc)
    return {
        "snapshot": "a" * 64,
        "backup_at": (clock - timedelta(hours=2)).isoformat(),
        "restore_at": (clock - timedelta(days=1)).isoformat(),
        "checks": {name: True for name in release_promote.CHECKS},
    }


class ArchiveSafetyTests(unittest.TestCase):
    def test_accepts_regular_archive(self):
        self.assertTrue(release_package.validate_members([
            tarentry("release", type=tarfile.DIRTYPE),
            tarentry("release/server.js", size=1),
            tarentry("release/public/sw.js", size=1),
            tarentry("release/erp-worker.mjs", size=1),
        ]))

    def test_rejects_absolute_or_traversal(self):
        for malicious in ("/etc/shadow", "release/../../etc/passwd", "../release/server.js", "other/server.js"):
            with self.subTest(path=malicious):
                with self.assertRaises(ValueError):
                    release_package.validate_members([tarentry("release/server.js"), tarentry(malicious)])

    def test_rejects_symlinks_hardlinks_devices_and_duplicates(self):
        for type in (tarfile.SYMTYPE, tarfile.LNKTYPE, tarfile.CHRTYPE):
            with self.subTest(type=type):
                with self.assertRaises(ValueError):
                    release_package.validate_members([tarentry("release/server.js"), tarentry("release/x", type=type)])
        with self.assertRaises(ValueError):
            release_package.validate_members([tarentry("release/server.js"), tarentry("release/server.js")])

    def test_size_bound_and_server_requirement(self):
        with self.assertRaises(ValueError):
            release_package.validate_members([tarentry("release/server.js", size=release_package.MAX_BYTES + 1)])
        with self.assertRaises(ValueError):
            release_package.validate_members([tarentry("release/public/file.js")])


class PreflightSafetyTests(unittest.TestCase):
    def test_fresh_complete_recovery_proof(self):
        clock = datetime(2026, 11, 17, 0, 0, tzinfo=timezone.utc)
        self.assertTrue(release_promote.recovery_checks(receipt(clock), clock=clock))

    def test_rejects_missing_proof(self):
        clock = datetime(2026, 11, 17, tzinfo=timezone.utc)
        example = receipt(clock)
        example["checks"]["payment_idempotency"] = False
        with self.assertRaises(RuntimeError):
            release_promote.recovery_checks(example, clock=clock)

    def test_rejects_stale_backup_or_restore(self):
        clock = datetime(2026, 11, 17, tzinfo=timezone.utc)
        old = receipt(clock)
        old["backup_at"] = (clock - timedelta(hours=38)).isoformat()
        with self.assertRaises(RuntimeError):
            release_promote.recovery_checks(old, clock=clock)
        old = receipt(clock)
        old["restore_at"] = (clock - timedelta(days=8)).isoformat()
        with self.assertRaises(RuntimeError):
            release_promote.recovery_checks(old, clock=clock)

    def test_rejects_future_or_naive_attestation(self):
        clock = datetime(2026, 11, 17, tzinfo=timezone.utc)
        for value in ("2026-11-18T00:00:00+00:00", "2026-11-16T00:00:00"):
            example = receipt(clock)
            example["backup_at"] = value
            with self.assertRaises((RuntimeError, ValueError)):
                release_promote.recovery_checks(example, clock=clock)

    def test_production_and_staging_database_isolation(self):
        release_promote.valid_pg_url("postgresql://x:y@localhost:5432/bababuilds_erp", production=True)
        release_promote.valid_pg_url("postgresql://x:y@127.0.0.1:5432/bababuilds_erp_staging_test", production=False)
        for url in ("postgresql://server.example.com/bababuilds_erp",
                    "file:/tmp/prod.db", "postgresql://localhost/bababuilds_erp_staging_test"):
            with self.assertRaises(RuntimeError):
                release_promote.valid_pg_url(url, production=True)
        with self.assertRaises(RuntimeError):
            release_promote.valid_pg_url("postgresql://localhost/bababuilds_erp", production=False)

    def test_migration_checksum_guard(self):
        digest = "a" * 64
        with patch.object(release_promote, "run", return_value="20261116000000_postgresql_baseline|" + digest):
            self.assertTrue(release_promote.check_schema_contract(
                {"20261116000000_postgresql_baseline": digest}
            ))
            with self.assertRaises(RuntimeError):
                release_promote.check_schema_contract(
                    {"20261116000000_postgresql_baseline": "b" * 64}
                )

    def test_prior_process_only_approved_node_and_directory(self):
        cfg = {
            "legacy_node": "/opt/bababuilds-erp/node22/bin/node",
            "legacy_release": "/opt/bababuilds-erp-cutover/cut1611b/app/.next/standalone",
            "node26": "/opt/bababuilds-erp/node26/bin/node",
        }
        good = {"pm2_env": {
            "pm_exec_path": cfg["legacy_node"], "pm_cwd": cfg["legacy_release"],
            "args": ["--env-file=/etc/bababuilds-erp/production-database.env",
                     cfg["legacy_release"] + "/server.js"],
            "env": {"NODE_ENV": "production", "DATABASE_URL": "do-not-log"},
        }}
        result = release_promote.snapshot_app(good, cfg)
        self.assertEqual(result["exec"], cfg["legacy_node"])
        self.assertEqual(result["cwd"], cfg["legacy_release"])
        good["pm2_env"]["pm_cwd"] = "/var/www/clubkeep/current"
        with self.assertRaises(RuntimeError):
            release_promote.snapshot_app(good, cfg)


def write_pkg(folder, name, version="1.0.0", deps=None, main="index.js", body="module.exports = function () {};"):
    target = folder / "node_modules" / name
    target.mkdir(parents=True, exist_ok=True)
    (target / "package.json").write_text(json.dumps(
        {"name": name, "version": version, "main": main, "dependencies": deps or {}}))
    (target / main).write_text(body)


def build_checkout(root, *, with_ioredis=True):
    """A tiny checkout: bullmq lists ioredis only as an optional peer, the app installs it."""
    root.mkdir(parents=True)
    (root / "ops" / "erp-worker").mkdir(parents=True)
    for name in ("worker", "notification-delivery", "report-delivery", "diagnostics"):
        (root / "ops" / "erp-worker" / (name + ".mjs")).write_text("export {};\n")
    write_pkg(root, "bullmq")
    bull = root / "node_modules" / "bullmq" / "package.json"
    bull.write_text(json.dumps({"name": "bullmq", "version": "1.0.0", "main": "index.js",
                                "peerDependencies": {"ioredis": ">=5"},
                                "peerDependenciesMeta": {"ioredis": {"optional": True}}}))
    for name in ("pg", "nodemailer", "web-push"):
        write_pkg(root, name)
    if with_ioredis:
        write_pkg(root, "ioredis", deps={"cluster-key-slot": "1.0.0"})
        write_pkg(root, "cluster-key-slot")
    (root / "package-lock.json").write_text(json.dumps({"packages": {
        "node_modules/ioredis": {"version": "1.0.0"}}}))


class WorkerRuntimePackagingTests(unittest.TestCase):
    def setUp(self):
        self.temp = Path(tempfile.mkdtemp(prefix="erp-pkg-test-"))
        self.addCleanup(shutil.rmtree, self.temp, True)
        self.root = self.temp / "checkout"
        self.release = self.temp / "release"
        self.release.mkdir()

    def test_driver_is_staged_with_transitive_dependency_and_loads_from_release(self):
        build_checkout(self.root)
        release_package.package_worker_runtime(self.root, self.release)
        self.assertTrue((self.release / "node_modules" / "ioredis" / "package.json").is_file())
        self.assertTrue((self.release / "node_modules" / "cluster-key-slot" / "package.json").is_file())

    def test_old_root_list_loses_the_driver(self):
        build_checkout(self.root)
        with patch.object(release_package, "WORKER_ROOTS", ("bullmq", "pg", "nodemailer", "web-push")):
            with self.assertRaises(RuntimeError):
                release_package.package_worker_runtime(self.root, self.release)

    def test_missing_driver_in_checkout_fails_build(self):
        build_checkout(self.root, with_ioredis=False)
        with self.assertRaises(RuntimeError):
            release_package.package_worker_runtime(self.root, self.release)

    def test_missing_transitive_dependency_fails_build(self):
        build_checkout(self.root)
        shutil.rmtree(self.root / "node_modules" / "cluster-key-slot")
        with self.assertRaises(RuntimeError):
            release_package.package_worker_runtime(self.root, self.release)

    def test_probe_rejects_driver_removed_after_staging_even_if_ancestor_has_it(self):
        build_checkout(self.root)
        release_package.package_worker_runtime(self.root, self.release)
        shutil.rmtree(self.release / "node_modules" / "ioredis")
        # An ancestor node_modules that could satisfy the import must not mask the gap.
        write_pkg(self.temp, "ioredis")
        with self.assertRaises(RuntimeError):
            release_package.verify_worker_runtime(self.release, self.root)

    def test_probe_rejects_missing_transitive_module_in_release(self):
        build_checkout(self.root)
        release_package.package_worker_runtime(self.root, self.release)
        (self.release / "node_modules" / "ioredis" / "index.js").write_text(
            "require('cluster-key-slot-gone'); module.exports = function () {};")
        with self.assertRaises(RuntimeError):
            release_package.verify_worker_runtime(self.release, self.root)

    def test_missing_worker_module_fails(self):
        build_checkout(self.root)
        release_package.package_worker_runtime(self.root, self.release)
        (self.release / "report-delivery.mjs").unlink()
        with self.assertRaises(RuntimeError):
            release_package.verify_worker_runtime(self.release, self.root)

    def test_version_must_match_lockfile(self):
        build_checkout(self.root)
        release_package.package_worker_runtime(self.root, self.release)
        (self.root / "package-lock.json").write_text(json.dumps({"packages": {
            "node_modules/ioredis": {"version": "9.9.9"}}}))
        with self.assertRaises(RuntimeError):
            release_package.verify_worker_runtime(self.release, self.root)


if __name__ == "__main__":
    unittest.main()
