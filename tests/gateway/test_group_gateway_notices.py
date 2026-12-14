"""A group that suppresses warnings hears only the agent; a DM keeps every notice.

``display.chats.<id>.suppress_warning_notifications`` already kept a RAISED turn's error out of such
a group (base.py ``_divert_group_turn_error``). The gateway's other text reached it anyway: the
failed / textless-turn reply ("Something went wrong", "Processing completed but no response"), the
busy and drain acks, and the voice-transcript echo (kh9010, Mochi's family group, 2026-12-14).
And a reaction in a free-response group started a model turn.
"""
import os
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest
import yaml

from gateway.config import Platform
from gateway.platforms.event import MessageEvent
from gateway.session import SessionSource
from tests.gateway.test_gateway_silence_tokens import _runner

GROUP = "14252693038-1407863591@g.us"
DM = "15550001111@s.whatsapp.net"


def _quiet_config():
    """The family profile's own setting (display.chats.<group>), nothing for the DM."""
    home = os.environ["HERMES_HOME"]
    with open(os.path.join(home, "config.yaml"), "w", encoding="utf-8") as fh:
        yaml.safe_dump({"display": {"chats": {GROUP: {"suppress_warning_notifications": True}}}}, fh)


def _src(chat_id):
    group = chat_id == GROUP
    return SessionSource(platform=Platform.WHATSAPP, chat_id=chat_id, chat_type="group" if group else "dm",
                         user_id="111@lid", user_name="Member A", message_id="3EB0MSG")


def _evt(chat_id, **kw):
    return MessageEvent(text="who is this?", source=_src(chat_id), message_id="3EB0MSG", **kw)


@pytest.fixture
def make(monkeypatch, tmp_path):
    _quiet_config()

    def _make():
        r = _runner(monkeypatch, tmp_path)
        r.adapters = {}
        return r
    return _make


@pytest.fixture
def runner(make):
    return make()


@pytest.mark.parametrize("result", [
    {"final_response": "⚠️ Something went wrong.", "failed": True, "api_calls": 1, "messages": []},
    {"final_response": "⚠️ Stopped before finishing.", "partial": True, "api_calls": 1, "messages": []},
    {"final_response": "⚠️ Processing completed but no response.", "gateway_notice": True, "api_calls": 1, "messages": []},
])
@pytest.mark.asyncio
async def test_failed_or_textless_turn_posts_nothing_in_quiet_group(make, result):
    for chat, posts in ((GROUP, False), (DM, True)):
        runner = make()
        runner._run_agent = AsyncMock(return_value=dict(result))
        assert bool(await runner._handle_message_with_agent(_evt(chat), _src(chat), "lane", 1)) is posts


@pytest.mark.asyncio
async def test_a_healthy_answer_still_posts_in_quiet_group(runner):
    runner._run_agent = AsyncMock(return_value={"final_response": "Mochi here.", "api_calls": 1, "messages": []})
    assert await runner._handle_message_with_agent(_evt(GROUP), _src(GROUP), "lane", 1) == "Mochi here."


@pytest.mark.asyncio
async def test_raised_turn_posts_nothing_in_quiet_group(make):
    for chat, posts in ((GROUP, False), (DM, True)):
        runner = make()
        runner._run_agent = AsyncMock(side_effect=RuntimeError("provider down"))
        assert bool(await runner._handle_message_with_agent(_evt(chat), _src(chat), "lane", 1)) is posts


@pytest.mark.asyncio
async def test_queued_chain_first_reply_notice_is_dropped_in_quiet_group(runner):
    for chat, delivered in ((GROUP, False), (DM, True)):
        runner._deliver_queued_first_response = AsyncMock(return_value=True)
        ctx = SimpleNamespace(session_key="lane", source=_src(chat), stream_consumer_holder=[None],
                              mute_notification_reply=False, persist_user_display_kind=None, reply_expected=True,
                              _status_thread_metadata=None, event_message_id=None, inbound_message_id="42",
                              run_generation=1)
        result = {"final_response": "⚠️ Something went wrong.", "failed": True, "api_calls": 1, "messages": []}
        await runner._run_agent_deliver_first_response(ctx, None, result, result, None)
        assert runner._deliver_queued_first_response.called is delivered


@pytest.mark.asyncio
async def test_busy_and_drain_acks_post_nothing_in_quiet_group(runner):
    for chat, sent in ((GROUP, 0), (DM, 1)):
        runner._send_busy_reply = AsyncMock()
        await runner._send_busy_ack_reply(_evt(chat), object(), "⏳ Queued for the next turn")
        assert runner._send_busy_reply.await_count == sent
        runner._send_busy_reply = AsyncMock()
        runner._delivery_adapter_for = lambda _s: object()
        runner._queue_during_drain_enabled = lambda _m: True
        runner._queue_or_replace_pending_event = lambda *_a: None
        await runner._send_busy_drain_notice(_evt(chat), "lane", "queue")
        assert runner._send_busy_reply.await_count == sent


@pytest.mark.asyncio
async def test_voice_transcript_echo_posts_nothing_in_quiet_group(runner):
    for chat, sent in ((GROUP, 0), (DM, 1)):
        adapter = SimpleNamespace(send=AsyncMock())
        await runner._echo_stt_transcripts(adapter, _src(chat), ["is this Lonavala"])
        assert adapter.send.await_count == sent


# What the bridge's own extractBridgeEvent returns for a Baileys reactionMessage (run under node
# against scripts/whatsapp-bridge/bridge_helpers.js, 2026-12-14), trimmed to the gate's fields.
_REACTION = {"chatId": GROUP, "isGroup": True, "body": "[Reaction: ❤️ to 3EB0592B37B46B91BAD378]",
             "hasMedia": False, "mediaType": "reaction", "nativeType": "reactionMessage",
             "hasQuotedMessage": False, "senderId": "111@lid", "messageId": "3EB0AAAAREACTION01"}


def test_reaction_starts_no_turn_in_a_free_response_group():
    from tests.gateway.test_whatsapp_group_gating import _make_adapter
    adapter = _make_adapter(require_mention=True, free_response_chats=[GROUP], group_policy="allowlist", group_allow_from=[GROUP])
    assert adapter._should_process_message({**_REACTION, "body": "who is this?", "mediaType": "",
                                            "nativeType": "conversation"}) is True
    assert adapter._should_process_message(_REACTION) is False


class _TextlessAgent:
    reply = ""

    def __init__(self, **kwargs):
        self.tools = []
        self.tool_progress_callback = kwargs.get("tool_progress_callback")

    def run_conversation(self, message, conversation_history=None, task_id=None, **kwargs):
        return {"final_response": type(self).reply, "messages": [], "api_calls": 1}


@pytest.mark.asyncio
@pytest.mark.parametrize("reply,flagged", [("", True), ("Mochi here.", False)])
async def test_runner_marks_its_own_reply_to_a_textless_turn(monkeypatch, tmp_path, reply, flagged):
    """The runner writes "Processing completed but no response" itself; delivery must be able to tell."""
    import importlib
    import sys
    import types
    from tests.gateway.test_queued_native_image_session_key import CaptureAdapter, _make_runner
    _TextlessAgent.reply = reply
    fake_dotenv = types.ModuleType("dotenv")
    fake_dotenv.load_dotenv = lambda *args, **kwargs: None
    monkeypatch.setitem(sys.modules, "dotenv", fake_dotenv)
    fake_run_agent = types.ModuleType("run_agent")
    fake_run_agent.AIAgent = _TextlessAgent
    monkeypatch.setitem(sys.modules, "run_agent", fake_run_agent)
    gateway_run = importlib.import_module("gateway.run")
    monkeypatch.setattr(gateway_run, "_hermes_home", tmp_path)
    monkeypatch.setattr(gateway_run, "_resolve_runtime_agent_kwargs", lambda: {"api_key": "***"})
    runner = _make_runner(CaptureAdapter())
    result = await runner._run_agent(message="hi", context_prompt="", history=[], source=SessionSource(
        platform=Platform.TELEGRAM, chat_id="-1001", chat_type="group"), session_id="s", session_key="k")
    assert bool(result.get("gateway_notice")) is flagged
    assert (result["final_response"] != reply) is flagged
