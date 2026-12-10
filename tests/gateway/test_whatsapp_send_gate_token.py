"""kh9010 fork: the adapter presents its send-gate token on every bridge session.

The bridge (scripts/whatsapp-bridge/send_gate.js) refuses gated routes without a known token, so a
session opened without the header would leave Hermes deaf (no /messages) and mute (no /send).
"""

import asyncio
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

from plugins.platforms.whatsapp import adapter as wa


def test_token_file_from_env_becomes_bearer_header(tmp_path, monkeypatch):
    tok = tmp_path / "dayflow.token"
    tok.write_text("abc123\n", encoding="utf-8")
    monkeypatch.setenv("HERMES_WHATSAPP_SEND_TOKEN_FILE", str(tok))
    assert wa._bridge_auth_headers() == {"Authorization": "Bearer abc123"}


def test_default_token_path_under_home(tmp_path, monkeypatch):
    monkeypatch.delenv("HERMES_WHATSAPP_SEND_TOKEN_FILE", raising=False)
    monkeypatch.setenv("HOME", str(tmp_path))
    assert wa._bridge_auth_headers() == {}
    d = tmp_path / ".config" / "wa-send-gate"
    d.mkdir(parents=True)
    (d / "hermes.token").write_text("h-tok", encoding="utf-8")
    assert wa._bridge_auth_headers() == {"Authorization": "Bearer h-tok"}


def test_missing_or_empty_token_sends_no_header(tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_WHATSAPP_SEND_TOKEN_FILE", str(tmp_path / "absent"))
    assert wa._bridge_auth_headers() == {}
    empty = tmp_path / "empty"
    empty.write_text("  \n", encoding="utf-8")
    monkeypatch.setenv("HERMES_WHATSAPP_SEND_TOKEN_FILE", str(empty))
    assert wa._bridge_auth_headers() == {}


def _ok(json_data):
    r = AsyncMock()
    r.status = 200
    r.json = AsyncMock(return_value=json_data)
    ctx = MagicMock()
    ctx.__aenter__ = AsyncMock(return_value=r)
    ctx.__aexit__ = AsyncMock(return_value=False)
    return ctx


def test_standalone_send_opens_its_session_with_the_token(tmp_path, monkeypatch):
    tok = tmp_path / "t"
    tok.write_text("s3cret", encoding="utf-8")
    monkeypatch.setenv("HERMES_WHATSAPP_SEND_TOKEN_FILE", str(tok))
    session = MagicMock()
    session.get = MagicMock(side_effect=lambda url, **kw: _ok({}))
    session.post = MagicMock(side_effect=lambda url, **kw: _ok({"messageId": "m1"}))
    session_ctx = MagicMock()
    session_ctx.__aenter__ = AsyncMock(return_value=session)
    session_ctx.__aexit__ = AsyncMock(return_value=False)
    with patch("aiohttp.ClientSession", return_value=session_ctx) as factory:
        res = asyncio.run(wa._standalone_send(SimpleNamespace(token="", extra={"bridge_port": 3000}), "12345", "hi"))
    assert res["success"] is True
    assert factory.call_args.kwargs.get("headers") == {"Authorization": "Bearer s3cret"}


def test_gateway_session_carries_the_token(tmp_path, monkeypatch):
    tok = tmp_path / "t"
    tok.write_text("gw", encoding="utf-8")
    monkeypatch.setenv("HERMES_WHATSAPP_SEND_TOKEN_FILE", str(tok))
    fake = SimpleNamespace()
    with patch("aiohttp.ClientSession") as factory, patch("asyncio.create_task") as ct:
        ct.side_effect = lambda coro: coro.close()
        fake._poll_messages = AsyncMock()
        wa.WhatsAppAdapter._attach_to_bridge(fake, managed_process=None)
    assert factory.call_args.kwargs.get("headers") == {"Authorization": "Bearer gw"}
