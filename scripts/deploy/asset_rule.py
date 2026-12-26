"""Shared deployment rules with no dependencies, so a standalone script can load this file by path."""
import json


def assets_required(manifest):
    """The private asset store is needed when the files module or the credit-backed runs module is on.

    Mirrors requiredModuleConfigurations ("assets" or "runs") in src/lib/project.ts for the core
    modules; tests/fixtures/asset-module-rule.json holds the shared expectation both sides must meet.
    A project extension that declares its own asset use must keep one of these modules on or select
    the store itself. A malformed manifest fails closed: it is never read as "not required".
    """
    modules = manifest.get("modules") if isinstance(manifest, dict) else None
    if not isinstance(modules, list) or any(not isinstance(module, str) for module in modules):
        raise ValueError("project.config.json: modules must be a list of module names")
    return "files" in modules or ("runs" in modules and "credits" in modules)


def unique_object(pairs):
    """JSON object hook: a repeated key would silently let the later one win."""
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate key in tracked configuration: " + key)
        result[key] = value
    return result


def read_unique_json(text):
    return json.loads(text, object_pairs_hook=unique_object)
