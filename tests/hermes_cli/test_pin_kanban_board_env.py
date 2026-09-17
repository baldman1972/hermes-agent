"""Tests for `_pin_kanban_board_env` helper invoked by `cmd_chat`.

Regression coverage for #20074: a chat session must export the active kanban
board into `HERMES_KANBAN_BOARD` at boot so subprocess shell-outs (e.g.
`hermes kanban …`) inherit the same board the in-process kanban tools resolve.
Without this, a concurrent `hermes kanban boards switch` from another session
can flip the global current-board file mid-turn and silently divert the
shell calls to a different DB.
"""
import importlib
import os

import pytest


@pytest.fixture(autouse=True)
def _isolate_kanban_board_env():
    """Snapshot `HERMES_KANBAN_BOARD` and restore it after the test.

    `_pin_kanban_board_env()` writes to ``os.environ`` directly, bypassing
    any ``monkeypatch.setenv`` tracking. Without this fixture the mutation
    leaks into subsequent tests and breaks anything that resolves a kanban
    path from the env (e.g. ``TestSharedBoardPaths`` in test_kanban_db.py).
    """
    prev = os.environ.get("HERMES_KANBAN_BOARD")
    os.environ.pop("HERMES_KANBAN_BOARD", None)
    try:
        yield
    finally:
        if prev is None:
            os.environ.pop("HERMES_KANBAN_BOARD", None)
        else:
            os.environ["HERMES_KANBAN_BOARD"] = prev


def test_pin_writes_resolved_board_when_env_unset(monkeypatch):
    main_mod = importlib.import_module("hermes_cli.main")

    import hermes_cli.config as config_mod
    import hermes_cli.kanban_db as kdb
    monkeypatch.setattr(config_mod, "load_config", lambda: {"kanban": {}})
    monkeypatch.setattr(kdb, "get_current_board", lambda: "space")

    main_mod._pin_kanban_board_env()

    assert main_mod.os.environ.get("HERMES_KANBAN_BOARD") == "space"


def test_profile_default_board_overrides_global_current(monkeypatch):
    main_mod = importlib.import_module("hermes_cli.main")

    import hermes_cli.config as config_mod
    import hermes_cli.kanban_db as kdb

    monkeypatch.setattr(
        config_mod,
        "load_config",
        lambda: {"kanban": {"default_board": "astra-main"}},
    )
    monkeypatch.setattr(kdb, "board_exists", lambda board: board == "astra-main")
    monkeypatch.setattr(
        kdb,
        "get_current_board",
        lambda: (_ for _ in ()).throw(AssertionError("global current must not win")),
    )

    main_mod._pin_kanban_board_env()

    assert main_mod.os.environ["HERMES_KANBAN_BOARD"] == "astra-main"


def test_missing_profile_default_board_falls_back_to_global_current(monkeypatch):
    main_mod = importlib.import_module("hermes_cli.main")

    import hermes_cli.config as config_mod
    import hermes_cli.kanban_db as kdb

    monkeypatch.setattr(
        config_mod,
        "load_config",
        lambda: {"kanban": {"default_board": "deleted-board"}},
    )
    monkeypatch.setattr(kdb, "board_exists", lambda _board: False)
    monkeypatch.setattr(kdb, "get_current_board", lambda: "default")

    main_mod._pin_kanban_board_env()

    assert main_mod.os.environ["HERMES_KANBAN_BOARD"] == "default"


@pytest.mark.parametrize(
    "loaded_config",
    [
        {"kanban": "legacy"},
        ["not", "a", "mapping"],
    ],
)
def test_malformed_profile_config_still_pins_global_current(
    monkeypatch, loaded_config
):
    main_mod = importlib.import_module("hermes_cli.main")

    import hermes_cli.config as config_mod
    import hermes_cli.kanban_db as kdb

    monkeypatch.setattr(config_mod, "load_config", lambda: loaded_config)
    monkeypatch.setattr(kdb, "get_current_board", lambda: "space")

    main_mod._pin_kanban_board_env()

    assert main_mod.os.environ["HERMES_KANBAN_BOARD"] == "space"


def test_profile_config_read_failure_still_pins_global_current(monkeypatch):
    main_mod = importlib.import_module("hermes_cli.main")

    import hermes_cli.config as config_mod
    import hermes_cli.kanban_db as kdb

    monkeypatch.setattr(
        config_mod,
        "load_config",
        lambda: (_ for _ in ()).throw(OSError("unreadable config")),
    )
    monkeypatch.setattr(kdb, "get_current_board", lambda: "space")

    main_mod._pin_kanban_board_env()

    assert main_mod.os.environ["HERMES_KANBAN_BOARD"] == "space"


def test_default_board_is_declared_in_config_schema():
    from hermes_cli.config_defaults import DEFAULT_CONFIG

    assert DEFAULT_CONFIG["kanban"]["default_board"] == ""


def test_pin_does_not_overwrite_existing_env(monkeypatch):
    monkeypatch.setenv("HERMES_KANBAN_BOARD", "preset")
    main_mod = importlib.import_module("hermes_cli.main")

    import hermes_cli.kanban_db as kdb

    def _explode():
        raise AssertionError("get_current_board must not be called when env is set")

    monkeypatch.setattr(kdb, "get_current_board", _explode)

    main_mod._pin_kanban_board_env()

    assert main_mod.os.environ.get("HERMES_KANBAN_BOARD") == "preset"


