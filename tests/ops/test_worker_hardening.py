"""Worker-only systemd hardening drop-in: pin, installer behavior and template agreement."""
import hashlib
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest

REPO = Path(__file__).resolve().parents[2]
INSTALLER = REPO / "scripts/operations/erp-worker-hardening-install.sh"
DROPIN = REPO / "ops/systemd/bababuilds-erp-worker-hardening.conf"
TEMPLATE = REPO / "ops/systemd/bababuilds-erp-worker.service"

FAKE_SYSTEMCTL = r"""#!/usr/bin/env bash
echo "$@" >> "$FAKE_LOG"
conf="$ERP_HARDENING_ROOT/etc/systemd/system/bababuilds-erp-worker.service.d/yy-erp-worker-hardening.conf"
hardened=false
[[ -f $conf && ${FAKE_IGNORE_DROPIN:-} != 1 ]] && hardened=true
value() {
  case "$1" in
    RestartPreventExitStatus) $hardened && echo 78 || echo "" ;;
    StartLimitBurst) echo 3 ;;
    StartLimitIntervalUSec) $hardened && echo 3min || echo 1min 30s ;;
    RestartUSec) $hardened && echo 15s || echo 5s ;;
    TimeoutStopUSec) $hardened && echo "2min 30s" || echo 1min ;;
    LogRateLimitIntervalUSec) $hardened && echo 30s || echo 0 ;;
    LogRateLimitBurst) $hardened && echo 60 || echo 0 ;;
    MainPID) echo "${FAKE_PID:-4242}" ;;
    *) echo "" ;;
  esac
}
case "$1" in
  cat) exit 0 ;;
  daemon-reload) [[ -n ${FAKE_PID_AFTER:-} ]] && echo "$FAKE_PID_AFTER" > "$FAKE_STATE_PID"; exit 0 ;;
  show)
    if [[ $2 == --value ]]; then
      [[ -f ${FAKE_STATE_PID:-/nonexistent} && $4 == MainPID ]] && { cat "$FAKE_STATE_PID"; exit 0; }
      value "$4"; exit 0
    fi
    for arg in "$@"; do [[ $arg != show && $arg != -p && $arg != bababuilds-erp-worker.service ]] && echo "$arg=$(value "$arg")"; done
    exit 0 ;;
  *) echo "unexpected: $*" >&2; exit 9 ;;
esac
"""


class HardeningInstallerTests(unittest.TestCase):
    def setUp(self):
        self.temp = Path(tempfile.mkdtemp(prefix="erp-hardening-"))
        self.addCleanup(shutil.rmtree, self.temp, True)
        (self.temp / "bin").mkdir()
        fake = self.temp / "bin" / "systemctl"
        fake.write_text(FAKE_SYSTEMCTL)
        fake.chmod(0o755)
        self.root = self.temp / "root"
        self.root.mkdir()
        self.log = self.temp / "calls.log"
        self.log.write_text("")
        self.conf = self.root / "etc/systemd/system/bababuilds-erp-worker.service.d/yy-erp-worker-hardening.conf"

    def run_installer(self, *args, **extra):
        env = {"PATH": f"{self.temp / 'bin'}:{os.environ['PATH']}", "ERP_HARDENING_ROOT": str(self.root),
               "FAKE_LOG": str(self.log), **extra}
        return subprocess.run(["bash", str(INSTALLER), *args], env=env, capture_output=True, text=True, timeout=60)

    def calls(self):
        return self.log.read_text()

    def test_pin_constant_matches_the_reviewed_file(self):
        pinned = re.search(r"EXPECTED_DROPIN_SHA256=([a-f0-9]{64})", INSTALLER.read_text()).group(1)
        self.assertEqual(pinned, hashlib.sha256(DROPIN.read_bytes()).hexdigest())

    def test_installs_verifies_effective_settings_and_never_restarts_anything(self):
        done = self.run_installer("install", str(DROPIN))
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertIn("ERP_WORKER_HARDENING_INSTALLED", done.stdout)
        self.assertEqual(self.conf.read_bytes(), DROPIN.read_bytes())
        self.assertIn("daemon-reload", self.calls())
        for forbidden in ("restart", "stop", "start", "kill", "mask", "disable", "reset-failed"):
            self.assertNotRegex(self.calls(), rf"(^|\s){forbidden}(\s|$)")
        for line in self.calls().splitlines():
            self.assertNotRegex(line, r"menuminute|clubkeep|redis|postgres|bababuilds-erp\.service")
        self.assertTrue((self.root / "var/lib/bababuilds-erp/worker-hardening/previous/ABSENT").exists())

    def test_rejects_a_source_that_is_not_the_reviewed_pin(self):
        tampered = self.temp / "tampered.conf"
        tampered.write_text(DROPIN.read_text() + "\n[Service]\nCPUQuota=10%\n")
        done = self.run_installer("install", str(tampered))
        self.assertNotEqual(done.returncode, 0)
        self.assertFalse(self.conf.exists())
        self.assertNotIn("daemon-reload", self.calls())

    def test_restores_previous_state_when_effective_settings_do_not_match(self):
        done = self.run_installer("install", str(DROPIN), FAKE_IGNORE_DROPIN="1")
        self.assertNotEqual(done.returncode, 0)
        self.assertIn("previous state restored", done.stderr)
        self.assertFalse(self.conf.exists())

    def test_preserves_and_restores_an_existing_dropin(self):
        self.conf.parent.mkdir(parents=True)
        self.conf.write_text("[Service]\nRestartSec=7s\n")
        done = self.run_installer("install", str(DROPIN))
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(self.conf.read_bytes(), DROPIN.read_bytes())
        back = self.run_installer("rollback")
        self.assertEqual(back.returncode, 0, back.stderr)
        self.assertEqual(self.conf.read_text(), "[Service]\nRestartSec=7s\n")

    def test_blocks_if_the_worker_process_changes_during_install(self):
        state = self.temp / "pid"
        done = self.run_installer("install", str(DROPIN), FAKE_STATE_PID=str(state), FAKE_PID_AFTER="9999")
        self.assertNotEqual(done.returncode, 0)


class TemplateAgreementTests(unittest.TestCase):
    def settings(self, path):
        pairs = {}
        for line in path.read_text().splitlines():
            if "=" in line and not line.lstrip().startswith("#"):
                key, value = line.split("=", 1)
                pairs.setdefault(key.strip(), value.strip())
        return pairs

    def test_template_and_dropin_agree_on_every_shared_setting(self):
        template, dropin = self.settings(TEMPLATE), self.settings(DROPIN)
        for key, value in dropin.items():
            self.assertEqual(template.get(key), value, key)

    def test_exit_78_is_not_restarted_and_restarts_are_bounded(self):
        dropin = self.settings(DROPIN)
        self.assertEqual(dropin["RestartPreventExitStatus"], "78")
        self.assertEqual(dropin["Restart"], "on-failure")
        self.assertEqual((dropin["StartLimitBurst"], dropin["StartLimitIntervalSec"], dropin["RestartSec"]),
                         ("3", "180", "15s"))
        self.assertEqual(dropin["TimeoutStopSec"], "150s")

    def test_dropin_only_sets_restart_stop_and_log_limits(self):
        allowed = {"StartLimitIntervalSec", "StartLimitBurst", "Restart", "RestartSec",
                   "RestartPreventExitStatus", "TimeoutStopSec", "LogRateLimitIntervalSec", "LogRateLimitBurst"}
        self.assertEqual(set(self.settings(DROPIN)), allowed)


if __name__ == "__main__":
    unittest.main()
