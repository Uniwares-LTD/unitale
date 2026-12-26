import importlib.util
import json
import tempfile
import unittest
from unittest.mock import patch
from pathlib import Path

MODULE = Path(__file__).resolve().parents[2] / "scripts/deploy/config.py"
spec = importlib.util.spec_from_file_location("deployment_config", MODULE)
config_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(config_module)

def fixture(root):
    manifest = json.loads((MODULE.parents[2] / "project.config.json").read_text())
    prefix = manifest["slug"].replace("-", "_")
    config = {"imageRepository": "ghcr.io/test/unibase"}
    for target, port in (("staging", 35101), ("production", 35102)):
        item = {"origin": f"https://{target}.example.test", "port": port,
                "firebaseProject": f"unibase-{target}-test", "mongoDatabase": f"{prefix}_{target}",
                "mongoUser": f"{prefix}_{target}"}
        item["redisImage"] = "redis@sha256:" + "b" * 64
        item["nginxImage"] = "nginx@sha256:" + "c" * 64
        item["ingressSubnet"] = "172.29.241.0/24" if target == "staging" else "172.29.242.0/24"
        config[target] = item
        directory = root / target
        directory.mkdir(parents=True, exist_ok=True)
        (directory / "redis-password").write_text("r" * 43)
        env = {"REDIS_URL": "redis://default:" + "r" * 43 + "@redis:6379", "APP_ENV": target, "APP_ORIGIN": item["origin"], "AUTH_MODE": "firebase",
               "FIREBASE_PROJECT_ID": item["firebaseProject"], "FIREBASE_API_KEY": "test-public-key",
               "FIREBASE_APP_ID": "test-public-app", "MONGODB_DATABASE": item["mongoDatabase"],
               "MONGODB_URI": f"mongodb+srv://{item['mongoUser']}:test-password@example.test",
               "ASSET_STORE": "s3", "ASSET_S3_ENDPOINT": "https://objects.example.test", "ASSET_S3_REGION": "auto",
               "ASSET_S3_BUCKET": "private-assets", "ASSET_S3_ACCESS_KEY_ID": "fixture", "ASSET_S3_SECRET_ACCESS_KEY": "fixture-secret"}
        (directory / "runtime.env").write_text("".join(f"{key}={value}\n" for key, value in env.items()))
        (directory / "firebase.json").write_text(json.dumps({"type": "service_account", "project_id": item["firebaseProject"], "private_key": "synthetic-fixture"}))
    (root / "config.json").write_text(json.dumps(config))
    return config


class ConfigTests(unittest.TestCase):
    def test_namespaced_extension_mcp_permissions(self):
        catalog = {"mcpPermissions": ["server:read"]}
        def values(permission):
            return {"MCP_ENABLED": "true", "MCP_TOKEN_FIXTURE": "x" * 43,
                    "MCP_CLIENTS_JSON": json.dumps([{"id": "fixture", "tokenEnv": "MCP_TOKEN_FIXTURE", "permissions": [permission]}])}
        config_module.validate_mcp(values("extension:booklets:write"), catalog)
        for invalid in ("extension:*:write", "extension:booklets:admin", "booklets:write"):
            with self.assertRaises(ValueError):
                config_module.validate_mcp(values(invalid), catalog)

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="unibase-deploy-test-")
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.config = fixture(self.root)

    def test_valid_isolated_inputs(self):
        for target in ("staging", "production"):
            values = config_module.validate(self.root, target)
            self.assertEqual(values[0], self.config[target]["origin"])
            self.assertNotIn("test-password", "".join(values))

    def test_appearance_presets(self):
        env = self.root / "staging/runtime.env"
        original = env.read_text()
        for style in ("classic", "glass", "soft-blue"):
            env.write_text(original + f"APP_STYLE={style}\n")
            config_module.validate(self.root, "staging")
        for style in ("", "unknown", "Glass"):
            env.write_text(original + f"APP_STYLE={style}\n")
            with self.assertRaises(ValueError):
                config_module.validate(self.root, "staging")

    def test_dify_bindings_are_private_and_validated(self):
        env = self.root / "staging/runtime.env"
        original = env.read_text()
        bindings = [{"id":"main","keyEnv":"DIFY_KEY_TEXT"}]
        extra = "DIFY_MODE=live\nDIFY_BASE_URL=https://dify.example.test/v1\nDIFY_ORCHESTRATORS_JSON=" + json.dumps(bindings) + "\nDIFY_KEY_TEXT=synthetic-private-key\n"
        env.write_text(original + extra)
        self.assertNotIn("synthetic-private-key", "".join(config_module.validate(self.root, "staging")))
        env.write_text(original + extra + "DIFY_CREDENTIAL_ENCRYPTION_KEY=" + "a" * 64 + "\n")
        config_module.validate(self.root, "staging")
        env.write_text(original + extra + "DIFY_CREDENTIAL_ENCRYPTION_KEY=invalid-canary\n")
        with self.assertRaises(ValueError):
            config_module.validate(self.root, "staging")
        for bad in (extra.replace("https://", "http://"), extra.replace("keyEnv", "invalidKeyRef"), extra.replace("DIFY_MODE=live", "DIFY_MODE=invalid")):
            env.write_text(original + bad)
            with self.assertRaises(ValueError):
                config_module.validate(self.root, "staging")

    def test_private_object_storage_settings_are_explicit_and_secret(self):
        env = self.root / "staging/runtime.env"
        original = env.read_text()
        settings = {"ASSET_STORE": "s3", "ASSET_S3_ENDPOINT": "https://objects.example.test",
                    "ASSET_S3_REGION": "us-east-1", "ASSET_S3_BUCKET": "private-assets",
                    "ASSET_S3_PREFIX": "run-assets", "ASSET_S3_ACCESS_KEY_ID": "fixture",
                    "ASSET_S3_SECRET_ACCESS_KEY": "fixture-secret", "ASSET_S3_FORCE_PATH_STYLE": "true"}
        def write(values):
            env.write_text(original + "".join(f"{key}={value}\n" for key, value in values.items()))
        env.write_text("".join(line + "\n" for line in original.splitlines() if not line.startswith(("ASSET_STORE=", "ASSET_S3_"))))
        original = env.read_text()
        write(settings)
        values = config_module.validate(self.root, "staging")
        self.assertNotIn("fixture-secret", "".join(values))
        for override in ({"ASSET_STORE": "unknown"}, {"ASSET_STORE": "mongo"}, {"ASSET_S3_ENDPOINT": "http://objects.example.test"},
                         {"ASSET_S3_ENDPOINT": "https://objects.example.test/path"}):
            write({**settings, **override})
            with self.assertRaises(ValueError):
                config_module.validate(self.root, "staging")
        # The MongoDB store, or no choice at all, is refused for a deployed environment (ADR 0001).
        env.write_text(original)
        with self.assertRaisesRegex(ValueError, "ASSET_STORE must be s3"):
            config_module.validate(self.root, "staging")
        # A missing setting is named, not reported as a generic failure.
        for name in ("ASSET_S3_ENDPOINT", "ASSET_S3_REGION", "ASSET_S3_BUCKET", "ASSET_S3_ACCESS_KEY_ID", "ASSET_S3_SECRET_ACCESS_KEY"):
            for value in (None, ""):
                write({key: item for key, item in settings.items() if key != name} | ({name: value} if value == "" else {}))
                with self.subTest(name=name, value=value), self.assertRaisesRegex(ValueError, name):
                    config_module.validate(self.root, "staging")

    def test_release_validates_the_host_file_before_and_the_merged_file_after_the_profile_merge(self):
        env = self.root / "staging/runtime.env"
        full = env.read_text()
        public = ("ASSET_STORE=", "ASSET_S3_ENDPOINT=", "ASSET_S3_REGION=", "ASSET_S3_BUCKET=")
        host_only = "".join(line + "\n" for line in full.splitlines() if not line.startswith(public))
        # A host file holding only the two credentials passes the pre-merge call, not the merged one.
        env.write_text(host_only)
        config_module.validate(self.root, "staging", host_only=True)
        with self.assertRaisesRegex(ValueError, "ASSET_STORE must be s3"):
            config_module.validate(self.root, "staging")
        # The merged file (host file plus the tracked profile's public settings) passes both.
        env.write_text(full)
        config_module.validate(self.root, "staging", host_only=True)
        config_module.validate(self.root, "staging")
        # A merged file missing one public setting fails, naming it.
        for name in ("ASSET_S3_ENDPOINT", "ASSET_S3_REGION", "ASSET_S3_BUCKET"):
            env.write_text("".join(line + "\n" for line in full.splitlines() if not line.startswith(name + "=")))
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, name):
                config_module.validate(self.root, "staging")
            config_module.validate(self.root, "staging", host_only=True)
        # A host file missing a credential fails already before the merge.
        for name in ("ASSET_S3_ACCESS_KEY_ID", "ASSET_S3_SECRET_ACCESS_KEY"):
            env.write_text("".join(line + "\n" for line in host_only.splitlines() if not line.startswith(name + "=")))
            with self.subTest(name=name), self.assertRaisesRegex(ValueError, name):
                config_module.validate(self.root, "staging", host_only=True)

    def test_host_only_flag_is_explicit_on_the_command_line(self):
        import subprocess, sys
        env = self.root / "staging/runtime.env"
        full = env.read_text()
        public = ("ASSET_STORE=", "ASSET_S3_ENDPOINT=", "ASSET_S3_REGION=", "ASSET_S3_BUCKET=")
        env.write_text("".join(line + "\n" for line in full.splitlines() if not line.startswith(public)))
        def run(*extra):
            return subprocess.run([sys.executable, str(MODULE), str(self.root), "staging", *extra], capture_output=True, text=True)
        self.assertEqual(run("--host-only").returncode, 0)
        # Without the flag, two arguments mean the full check, which needs the public settings.
        result = run()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("ASSET_STORE", result.stderr)
        self.assertNotEqual(run("--host-only", str(env)).returncode, 0)

    def test_a_project_without_the_asset_modules_needs_no_bucket_settings(self):
        env = self.root / "staging/runtime.env"
        env.write_text("".join(line + "\n" for line in env.read_text().splitlines() if not line.startswith(("ASSET_STORE=", "ASSET_S3_"))))
        for modules, needed in ((["mcp"], False), (["credits", "runs"], True), (["runs"], False), (["files"], True)):
            manifest = self.root / "manifest.json"
            manifest.write_text(json.dumps({**json.loads(config_module.MANIFEST.read_text()), "modules": modules}))
            with self.subTest(modules=modules), patch.object(config_module, "MANIFEST", manifest):
                if needed:
                    with self.assertRaisesRegex(ValueError, "ASSET_S3_ACCESS_KEY_ID"):
                        config_module.validate(self.root, "staging", host_only=True)
                else:
                    config_module.validate(self.root, "staging", host_only=True)
                    config_module.validate(self.root, "staging")

    def test_asset_rule_matches_the_shared_table_and_fails_closed_on_a_malformed_manifest(self):
        table = json.loads((MODULE.parents[2] / "tests/fixtures/asset-module-rule.json").read_text())
        self.assertEqual(len(table["cases"]), 128)
        for case in table["cases"]:
            self.assertEqual(config_module.asset_rule.assets_required({"modules": case["modules"]}), case["assets"], case["modules"])
        import importlib
        import sys
        sys.path.insert(0, str(MODULE.parent))
        try:
            environment = importlib.import_module("environment")
        finally:
            sys.path.remove(str(MODULE.parent))
        # One rule: the helper the environment tooling uses is the same code.
        self.assertEqual(environment.assets_required.__code__.co_code, config_module.asset_rule.assets_required.__code__.co_code)
        self.assertEqual(environment.unique_object.__code__.co_code, config_module.asset_rule.unique_object.__code__.co_code)
        env = self.root / "staging/runtime.env"
        env.write_text("".join(line + "\n" for line in env.read_text().splitlines() if not line.startswith(("ASSET_STORE=", "ASSET_S3_"))))
        real = json.loads(config_module.MANIFEST.read_text())
        without = {key: value for key, value in real.items() if key != "modules"}
        for bad in (without, {**real, "modules": "files"}, {**real, "modules": None}, {**real, "modules": ["files", 3]}, {**real, "modules": {"files": True}}):
            manifest = self.root / "manifest.json"
            manifest.write_text(json.dumps(bad))
            for module in (config_module.asset_rule, environment):
                with self.subTest(bad=bad.get("modules", "missing"), module=module.__name__), self.assertRaisesRegex(ValueError, "modules"):
                    module.assets_required(bad)
            for host_only in (True, False):
                with self.subTest(bad=bad.get("modules", "missing"), host_only=host_only), patch.object(config_module, "MANIFEST", manifest), \
                        self.assertRaisesRegex(ValueError, "modules"):
                    config_module.validate(self.root, "staging", host_only=host_only)

    def test_command_line_names_a_failing_setting_and_never_prints_a_value(self):
        import subprocess, sys
        env = self.root / "staging/runtime.env"
        original = env.read_text()
        def run(*extra):
            return subprocess.run([sys.executable, str(config_module.__file__), str(self.root), "staging", *extra],
                                  capture_output=True, text=True)
        env.write_text("".join(line + "\n" for line in original.splitlines() if not line.startswith("ASSET_S3_SECRET_ACCESS_KEY=")))
        result = run()
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("ASSET_S3_SECRET_ACCESS_KEY", result.stderr)
        env.write_text(original.replace("https://objects.example.test", "https://objects.example.test/secret-path"))
        result = run(str(env))
        self.assertIn("ASSET_S3_ENDPOINT", result.stderr)
        for canary in ("fixture-secret", "secret-path", "test-password", "r" * 43):
            self.assertNotIn(canary, result.stdout + result.stderr)
        # No named setting for other failures: the generic text only.
        env.write_text(original + "UNKNOWN_SETTING=canary\n")
        result = run(str(env))
        self.assertNotIn("canary", result.stdout + result.stderr)

    def test_each_shared_identity_is_rejected(self):
        for field in ("origin", "port", "firebaseProject", "mongoDatabase", "mongoUser"):
            with self.subTest(field=field):
                config = json.loads(json.dumps(self.config))
                config["staging"][field] = config["production"][field]
                (self.root / "config.json").write_text(json.dumps(config))
                with self.assertRaises(ValueError):
                    config_module.validate(self.root, "staging")

    def test_staging_cannot_use_production_runtime_or_credential(self):
        for filename in ("runtime.env", "firebase.json"):
            with self.subTest(filename=filename):
                fixture(self.root)
                (self.root / "staging" / filename).write_bytes((self.root / "production" / filename).read_bytes())
                with self.assertRaises(ValueError):
                    config_module.validate(self.root, "staging")

    def test_unknown_emulator_or_shell_code_setting_rejected(self):
        for extra in ("FIREBASE_AUTH_EMULATOR_HOST=localhost:9099", "PATH=/tmp/unsafe", "APP_ENV=production"):
            with self.subTest(extra=extra):
                fixture(self.root)
                with (self.root / "staging/runtime.env").open("a") as file:
                    file.write(extra + "\n")
                with self.assertRaises(ValueError):
                    config_module.validate(self.root, "staging")

    def test_atlas_user_must_match_selected_environment(self):
        env = self.root / "staging/runtime.env"
        env.write_text(env.read_text().replace(
            f"mongodb+srv://{self.config['staging']['mongoUser']}:",
            f"mongodb+srv://{self.config['production']['mongoUser']}:"))
        with self.assertRaises(ValueError):
            config_module.validate(self.root, "staging")

    def test_shared_tunnel_needs_no_environment_token(self):
        config_module.validate(self.root, "staging")
        self.assertFalse((self.root / "staging/tunnel-token").exists())

    def test_mcp_clients_hosts_and_run_selection(self):
        env = self.root / "staging/runtime.env"
        original = env.read_text()
        values = {
            "MCP_ENABLED": "true",
            "MCP_CLIENTS_JSON": json.dumps([{"id": "dify", "tokenEnv": "MCP_TOKEN_DIFY", "permissions": ["run:read", "artifact:write"]}]),
            "MCP_TOKEN_DIFY": "s" * 43,
            "MCP_ALLOWED_HOSTS_JSON": '["tools.example.test"]',
            "RUN_MCP_CLIENT_ID": "dify",
        }
        def write(extra):
            env.write_text(original + "".join(f"{k}={v}\n" for k, v in extra.items()))
        write(values)
        self.assertNotIn("s" * 43, "".join(config_module.validate(self.root, "staging")))
        for changes in ({"MCP_TOKEN_DIFY": "short"}, {"MCP_TOKEN_bad": "x" * 43},
                        {"RUN_MCP_CLIENT_ID": "missing"}, {"MCP_ALLOWED_HOSTS_JSON": '["*.example.test"]'},
                        {"MCP_ENABLED": "yes"},
                        {"MCP_CLIENTS_JSON": values["MCP_CLIENTS_JSON"].replace("artifact:write", "admin:all")}):
            write({**values, **changes})
            with self.assertRaises(ValueError):
                config_module.validate(self.root, "staging")

    def test_persona_completion_connection_validation(self):
        env = self.root / "staging/runtime.env"
        original = env.read_text()
        values = {"PERSONA_COMPLETION_MODE": "live", "PERSONA_COMPLETION_BASE_URL": "https://model.example.test/v1", "PERSONA_COMPLETION_API_KEY": "completion-secret-canary"}
        def write(extra):
            env.write_text(original + "".join(f"{key}={value}\n" for key, value in extra.items()))
        write(values)
        self.assertNotIn(values["PERSONA_COMPLETION_API_KEY"], "".join(config_module.validate(self.root, "staging")))
        for changes in ({"PERSONA_COMPLETION_MODE": "unknown"}, {"PERSONA_COMPLETION_API_KEY": ""},
                        {"PERSONA_COMPLETION_BASE_URL": "http://127.0.0.1/v1"},
                        {"PERSONA_COMPLETION_BASE_URL": "https://user:password@example.test/v1"},
                        {"PERSONA_COMPLETION_BASE_URL": "https://example.test/v1?token=private"}):
            write({**values, **changes})
            with self.assertRaises(ValueError) as caught:
                config_module.validate(self.root, "staging")
            self.assertNotIn("completion-secret-canary", str(caught.exception))
