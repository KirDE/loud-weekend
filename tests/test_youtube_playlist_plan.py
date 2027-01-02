import copy
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts/spotify_gmm_2026"))
from youtube_playlist_plan import (
    publish_plan,
    discover_plan,
    failure_diagnostic,
    NoVerifiedSongs,
    ReconciliationRequired,
    QuotaBoundReached,
    ProviderWriteRejected,
    NamedFailure,
)

PLAYLIST = "PLsynthetic001"
VIDEOS = [str(i).zfill(11) for i in range(1, 105)]


def song_report(count):
    return {
        "slug": "synthetic",
        "editionYear": 2027,
        "expectedUrl": f"https://music.youtube.com/playlist?list={PLAYLIST}",
        "sourceReport": {
            "playlist_name": "Synthetic festival 2027",
            "report": [
                {
                    "artist": f"Act {start}",
                    "tracks": [f"Act {start} - Song {i}" for i in range(start, min(start + 5, count))],
                }
                for start in range(0, count, 5)
            ],
        },
    }


class Provider:
    def __init__(self, creating=False, videos=None):
        self.plan = {
            "slug": "synthetic",
            "editionYear": 2027,
            "expectedUrl": ""
            if creating
            else f"https://music.youtube.com/playlist?list={PLAYLIST}",
            "title": "Synthetic festival 2027",
            "description": "Synthetic description",
            "videoIds": VIDEOS[:3],
            "artists": 1,
            "sourceTracks": 3,
        }
        self.saved = {
            "marker": "festival-radar:youtube:synthetic",
            "sent": False,
            "playlistId": None,
            "creationMetadata": None,
            "pendingInsert": None,
            "pendingMetadata": None,
        }
        self.metadata = (
            None
            if creating
            else {
                "id": PLAYLIST,
                "snippet": {
                    "title": self.plan["title"],
                    "description": self.plan["description"],
                    "channelId": "owner",
                },
                "status": {"privacyStatus": "public"},
            }
        )
        self.items = [{"id": f"item-{i}", "video": v} for i, v in enumerate(videos or [])]
        self.serial = len(self.items)
        self.calls, self.progress = [], []
        self.fenced = False
        self.lost = False
        self.unknown = None
        self.delayed = False
        self.delayed_insert = None
        self.fail_bind = False
        self.drop_insert = False
        self.wrong_order = False
        self.duplicate_discovery = False
        self.gone = set()

    def guard(self):
        if self.lost:
            raise RuntimeError("lease lost")
        self.fenced = True

    def state(self, action, payload=None):
        if self.lost:
            raise RuntimeError("lease lost")
        if action == "reserve":
            if self.saved["sent"]:
                raise AssertionError("create resent")
            self.saved["sent"] = True
            self.saved["creationMetadata"] = copy.deepcopy(payload)
        elif action == "bind":
            if self.fail_bind:
                raise RuntimeError("ID persistence failed")
            self.saved["playlistId"] = payload
        elif action == "adopt":
            if self.saved["sent"]:
                raise AssertionError("adoption overwrote reservation")
            self.saved.update(sent=True, playlistId=payload["playlistId"], adopted=True)
        elif action == "insert":
            if self.saved["pendingInsert"]:
                raise AssertionError("insert intent overwritten")
            self.saved["pendingInsert"] = copy.deepcopy(payload)
        elif action == "confirm":
            if self.saved["pendingInsert"] != payload:
                raise AssertionError("wrong confirmation")
            self.saved["pendingInsert"] = None
        elif action == "metadata":
            self.saved["pendingMetadata"] = copy.deepcopy(payload)
        elif action == "metadata-confirm":
            if self.saved["pendingMetadata"] != payload:
                raise AssertionError("wrong metadata confirmation")
            self.saved["pendingMetadata"] = None
        elif action.endswith("-rejected"):
            key = {
                "create-rejected": "creationMetadata",
                "insert-rejected": "pendingInsert",
                "metadata-rejected": "pendingMetadata",
            }[action]
            if self.saved[key] != payload["intent"]:
                raise AssertionError("wrong rejected intent")
            self.saved[key] = None
            if action == "create-rejected":
                self.saved["sent"] = False
            self.saved["lastRejectedWrite"] = payload["rejection"]
            if payload["rejection"] == {"status": 404, "reason": "videoNotFound"}:
                refused = self.saved.setdefault("refusedVideos", {"jobId": "job", "videoIds": []})
                refused["videoIds"].append(payload["intent"]["expectedIds"][payload["intent"]["position"]])
        return copy.deepcopy(self.saved)

    def request(self, method, url, **kwargs):
        if not self.fenced:
            raise AssertionError("provider call not fenced")
        self.fenced = False
        resource = url.rsplit("/", 1)[-1]
        self.calls.append((method, resource))
        params = kwargs.get("params", {})
        if resource == "channels":
            return {"items": [{"id": "owner"}], "pageInfo": {"totalResults": 1}}
        if resource == "playlists":
            if method == "GET":
                items = [copy.deepcopy(self.metadata)] if self.metadata else []
                if self.duplicate_discovery and "mine" in params:
                    items.append({**copy.deepcopy(self.metadata), "id": "PLduplicate001"})
                return {"items": items, "pageInfo": {"totalResults": len(items)}}
            if method == "POST":
                if not self.saved["sent"]:
                    raise AssertionError("create intent not durable")
                self.metadata = {
                    "id": PLAYLIST,
                    "snippet": {**kwargs["json"]["snippet"], "channelId": "owner"},
                    "status": kwargs["json"]["status"],
                }
                if self.unknown == "create":
                    self.unknown = None
                    raise TimeoutError("create accepted remotely")
                return self.metadata
            if method == "PUT":
                if not self.saved["pendingMetadata"]:
                    raise AssertionError("metadata intent not durable")
                self.metadata = {
                    "id": PLAYLIST,
                    "snippet": {**kwargs["json"]["snippet"], "channelId": "owner"},
                    "status": kwargs["json"]["status"],
                }
                if self.unknown == "metadata":
                    self.unknown = None
                    raise TimeoutError("metadata accepted remotely")
                return self.metadata
        if resource == "playlistItems":
            if method == "GET":
                offset = int(params.get("pageToken", 0))
                items = [
                    {
                        "id": item["id"],
                        "snippet": {
                            "playlistId": PLAYLIST,
                            "position": pos,
                            "resourceId": {"kind": "youtube#video", "videoId": item["video"]},
                        },
                    }
                    for pos, item in enumerate(self.items)
                ][offset : offset + 50]
                result = {"items": items, "pageInfo": {"totalResults": len(self.items)}}
                if offset + 50 < len(self.items):
                    result["nextPageToken"] = str(offset + 50)
                return result
            if method == "DELETE":
                self.items = [item for item in self.items if item["id"] != params["id"]]
                if self.unknown == "delete":
                    self.unknown = None
                    raise TimeoutError("delete accepted remotely")
                return {}
            if method == "POST":
                snippet = kwargs["json"]["snippet"]
                if self.saved["pendingInsert"] is None:
                    raise AssertionError("insert intent not durable")
                if snippet["resourceId"]["videoId"] in self.gone:
                    raise ProviderWriteRejected(404, "videoNotFound")
                self.serial += 1
                item = {"id": f"new-{self.serial}", "video": snippet["resourceId"]["videoId"]}
                if self.delayed:
                    self.delayed_insert = item
                elif not self.drop_insert:
                    self.items.insert(0 if self.wrong_order else snippet["position"], item)
                if self.unknown == "insert":
                    self.unknown = None
                    raise TimeoutError("insert unknown")
                return {"id": item["id"]}
        raise AssertionError("unexpected API request")

    def run(self, **options):
        return publish_plan(
            self.plan,
            self.request,
            self.guard,
            self.state,
            lambda data: self.progress.append(data),
            wait=lambda delay: None,
            **options,
        )

    def writes(self, resource=None):
        return [
            call
            for call in self.calls
            if call[0] != "GET" and (resource is None or call[1] == resource)
        ]


class YoutubePlanTests(unittest.TestCase):
    def test_wrong_or_unproven_provider_edition_is_never_modified(self):
        for title, description in [
            ("Synthetic festival 2026", "old lineup"),
            ("Synthetic festival", "edition 2027"),
            ("Synthetic festival 2027", "edition 2026"),
            ("Synthetic festival 2026 / 2027", ""),
        ]:
            with self.subTest(title=title, description=description):
                provider = Provider(videos=VIDEOS[3:8])
                provider.metadata["snippet"].update(title=title, description=description)
                before = copy.deepcopy((provider.items, provider.metadata, provider.saved))
                with self.assertRaisesRegex(
                    ReconciliationRequired, "youtube_playlist_edition_mismatch"
                ):
                    provider.run()
                self.assertEqual(provider.writes(), [])
                self.assertEqual((provider.items, provider.metadata, provider.saved), before)

    def test_historical_job_is_refused_without_provider_calls(self):
        provider = Provider()
        provider.plan["editionYear"] = 2025
        provider.plan["title"] = "Synthetic festival 2025"
        with self.assertRaisesRegex(ReconciliationRequired, "youtube_historical_edition_protected"):
            provider.run()
        self.assertEqual(provider.calls, [])

    def test_ambiguous_insert_on_historical_playlist_is_not_cleared(self):
        provider = Provider(videos=VIDEOS[:2])
        provider.metadata["snippet"]["title"] = "Synthetic festival 2026"
        provider.saved["pendingInsert"] = {
            "playlistId": PLAYLIST,
            "expectedIds": VIDEOS[:2],
            "beforeIds": (VIDEOS[:2])[:-1],
            "position": len(VIDEOS[:2]) - 1,
        }
        before = copy.deepcopy(provider.saved)
        with self.assertRaisesRegex(ReconciliationRequired, "youtube_playlist_edition_mismatch"):
            provider.run()
        self.assertEqual(provider.saved, before)
        self.assertEqual(provider.writes(), [])

    def test_explicit_rejected_write_releases_only_its_exact_intent(self):
        for creating, method, resource in [
            (True, "POST", "playlists"),
            (False, "POST", "playlistItems"),
            (False, "PUT", "playlists"),
        ]:
            provider = Provider(creating=creating)
            if method == "PUT":
                provider.metadata["snippet"]["title"] = "Old title 2027"

            def request(verb, url, **kwargs):
                if verb == method and url.endswith("/" + resource):
                    raise ProviderWriteRejected(403, "quotaExceeded")
                return provider.request(verb, url, **kwargs)

            with self.assertRaises(ProviderWriteRejected):
                publish_plan(
                    provider.plan,
                    request,
                    provider.guard,
                    provider.state,
                    provider.progress.append,
                    wait=lambda delay: None,
                )
            self.assertIsNone(provider.saved["pendingInsert"])
            self.assertIsNone(provider.saved["pendingMetadata"])
            if creating:
                self.assertFalse(provider.saved["sent"])
            self.assertEqual(provider.saved["lastRejectedWrite"]["reason"], "quotaExceeded")
            self.assertEqual(provider.writes(), [])

    def test_removed_video_is_left_out_and_the_other_songs_follow(self):
        provider = Provider(creating=True)
        provider.plan.update(videoIds=VIDEOS[:5], sourceTracks=5)
        provider.gone = {VIDEOS[1]}
        self.assertEqual(provider.run()["tracks"], 4)
        self.assertEqual([item["video"] for item in provider.items], [VIDEOS[0], *VIDEOS[2:5]])
        self.assertEqual(provider.progress[-1]["totalTracks"], 4)
        self.assertTrue(provider.progress[-1]["complete"])
        self.assertIsNone(provider.saved["pendingInsert"])
        self.assertEqual(len(provider.writes("playlistItems")), 5)
        # A later run of the same job, for example after a crash, does not try the video again.
        del provider.items[-1]
        self.assertEqual(provider.run()["tracks"], 4)
        self.assertEqual(len(provider.writes("playlistItems")), 6)

    def test_other_not_found_answers_still_end_the_run(self):
        provider = Provider()

        def request(method, url, **kwargs):
            if method == "POST":
                raise ProviderWriteRejected(404, "playlistNotFound")
            return provider.request(method, url, **kwargs)

        with self.assertRaises(ProviderWriteRejected):
            publish_plan(
                provider.plan, request, provider.guard, provider.state, provider.progress.append
            )
        self.assertEqual(provider.progress[-1]["totalTracks"], 3)

    def test_acknowledged_insert_eventually_appears_without_resend(self):
        provider = Provider()
        provider.delayed = True
        delays = []

        def wait(delay):
            delays.append(delay)
            provider.items.append(provider.delayed_insert)

        result = publish_plan(
            provider.plan,
            provider.request,
            provider.guard,
            provider.state,
            provider.progress.append,
            wait=wait,
        )
        self.assertEqual(result["tracks"], 3)
        self.assertEqual(delays, [1, 1, 1])
        self.assertEqual(provider.writes("playlistItems").count(("POST", "playlistItems")), 3)
        self.assertIsNone(provider.saved["pendingInsert"])

    def test_readback_mismatch_is_bounded_and_never_replays_post(self):
        provider = Provider()
        provider.drop_insert = True
        waits = []
        with self.assertRaisesRegex(ReconciliationRequired, "youtube_insert_readback_failed"):
            publish_plan(
                provider.plan,
                provider.request,
                provider.guard,
                provider.state,
                provider.progress.append,
                wait=waits.append,
            )
        self.assertEqual(waits, [1, 2, 4, 8])
        self.assertEqual(provider.writes("playlistItems"), [("POST", "playlistItems")])
        self.assertIsNotNone(provider.saved["pendingInsert"])

    def test_lease_loss_during_readback_wait_prevents_more_calls(self):
        provider = Provider()
        provider.delayed = True

        def wait(delay):
            provider.lost = True

        with self.assertRaisesRegex(RuntimeError, "lease lost"):
            publish_plan(
                provider.plan,
                provider.request,
                provider.guard,
                provider.state,
                provider.progress.append,
                wait=wait,
            )
        self.assertEqual(provider.writes("playlistItems"), [("POST", "playlistItems")])
        self.assertIsNotNone(provider.saved["pendingInsert"])

    def test_missing_binding_adopts_owned_exact_existing_playlist(self):
        provider = Provider(creating=True, videos=VIDEOS[:3])
        provider.metadata = {
            "id": PLAYLIST,
            "snippet": {
                "title": provider.plan["title"],
                "description": provider.plan["description"],
                "channelId": "owner",
            },
            "status": {"privacyStatus": "public"},
        }
        provider.run()
        self.assertTrue(provider.saved["adopted"])
        self.assertEqual(provider.saved["playlistId"], PLAYLIST)
        self.assertNotIn(("POST", "playlists"), provider.writes())
        self.assertEqual(provider.writes(), [("PUT", "playlists")])

    def test_malformed_owned_discovery_leaves_no_intent_and_valid_retry_adopts(self):
        for invalid_id in (None, 123, "", "bad", "bad/id-with-slash"):
            with self.subTest(invalid_id=invalid_id):
                provider = Provider(creating=True, videos=VIDEOS[:3])
                provider.metadata = {
                    "id": invalid_id,
                    "snippet": {
                        "title": provider.plan["title"],
                        "description": provider.plan["description"],
                        "channelId": "owner",
                    },
                    "status": {"privacyStatus": "public"},
                }
                before = copy.deepcopy((provider.saved, provider.metadata, provider.items))
                actions = []

                def state(action, payload=None):
                    actions.append(action)
                    return provider.state(action, payload)

                with self.assertRaisesRegex(
                    ReconciliationRequired, "^youtube_invalid_owned_discovery_id$"
                ):
                    publish_plan(
                        provider.plan,
                        provider.request,
                        provider.guard,
                        state,
                        provider.progress.append,
                        wait=lambda delay: None,
                    )
                self.assertEqual(actions, ["read"])
                self.assertEqual(provider.calls, [("GET", "channels"), ("GET", "playlists")])
                self.assertEqual(provider.writes(), [])
                self.assertEqual((provider.saved, provider.metadata, provider.items), before)
                provider.metadata["id"] = PLAYLIST
                result = publish_plan(
                    provider.plan,
                    provider.request,
                    provider.guard,
                    state,
                    provider.progress.append,
                    wait=lambda delay: None,
                )
                self.assertEqual(result["tracks"], 3)
                self.assertTrue(provider.saved["adopted"])
                self.assertEqual(provider.saved["playlistId"], PLAYLIST)
                self.assertEqual(actions.count("adopt"), 1)
                self.assertNotIn("reserve", actions)
                self.assertEqual(provider.writes(), [("PUT", "playlists")])

    def test_invalid_id_after_durable_creation_keeps_original_diagnostic_and_intent(self):
        for phase in ("create-response", "reserved-discovery", "saved-id"):
            with self.subTest(phase=phase):
                provider = Provider(creating=True)
                if phase != "create-response":
                    provider.saved.update(
                        sent=True,
                        creationMetadata={
                            "title": provider.plan["title"],
                            "description": provider.plan["description"],
                        },
                    )
                    provider.metadata = {
                        "id": "bad",
                        "snippet": {"channelId": "owner", **provider.saved["creationMetadata"]},
                    }
                    if phase == "saved-id":
                        provider.saved["playlistId"] = "bad"
                before = copy.deepcopy(provider.saved)

                def request(method, url, **kwargs):
                    response = provider.request(method, url, **kwargs)
                    return {**response, "id": "bad"} if method == "POST" else response

                with self.assertRaisesRegex(ReconciliationRequired, "^youtube_invalid_created_id$"):
                    publish_plan(
                        provider.plan,
                        request,
                        provider.guard,
                        provider.state,
                        provider.progress.append,
                        wait=lambda delay: None,
                    )
                self.assertTrue(provider.saved["sent"])
                self.assertIsNotNone(provider.saved["creationMetadata"])
                if phase == "create-response":
                    self.assertIsNone(provider.saved["playlistId"])
                    self.assertEqual(provider.writes(), [("POST", "playlists")])
                else:
                    self.assertEqual(provider.saved, before)
                    self.assertEqual(provider.writes(), [])

    def test_existing_discovery_does_not_treat_advisory_total_as_missing_page(self):
        provider = Provider(creating=True, videos=VIDEOS[:3])
        provider.metadata = {
            "id": PLAYLIST,
            "snippet": {
                "title": provider.plan["title"],
                "description": provider.plan["description"],
                "channelId": "owner",
            },
            "status": {"privacyStatus": "public"},
        }

        def request(method, url, **kwargs):
            result = provider.request(method, url, **kwargs)
            if (
                method == "GET"
                and kwargs.get("params", {}).get("mine") == "true"
                and url.endswith("/playlists")
            ):
                result["pageInfo"]["totalResults"] += 2
            return result

        publish_plan(
            provider.plan,
            request,
            provider.guard,
            provider.state,
            provider.progress.append,
            wait=lambda delay: None,
        )
        self.assertNotIn(("POST", "playlists"), provider.writes())

    def test_multiple_owned_existing_matches_refuse_creation(self):
        provider = Provider(creating=True)
        provider.metadata = {
            "id": PLAYLIST,
            "snippet": {
                "title": provider.plan["title"],
                "description": provider.plan["description"],
                "channelId": "owner",
            },
            "status": {"privacyStatus": "public"},
        }
        provider.duplicate_discovery = True
        with self.assertRaisesRegex(ReconciliationRequired, "youtube_existing_identity_ambiguous"):
            provider.run()
        self.assertEqual(provider.writes(), [])

    def test_renamed_protected_archive_does_not_block_new_current_creation(self):
        for description in ["renamed historical metadata", None]:
            with self.subTest(description=description):
                provider = Provider(creating=True)
                archived = "PLhistorical001"
                provider.saved["archivedPlaylistIds"] = [archived]
                old = {
                    "id": archived,
                    "snippet": {
                        "channelId": "owner",
                        "title": provider.plan["title"],
                        "description": description or provider.plan["description"],
                    },
                }

                def request(method, url, **kwargs):
                    result = provider.request(method, url, **kwargs)
                    if (
                        method == "GET"
                        and url.endswith("/playlists")
                        and "mine" in kwargs.get("params", {})
                    ):
                        result["items"].append(copy.deepcopy(old))
                        result["pageInfo"]["totalResults"] += 1
                    if method != "GET":
                        self.assertNotEqual(kwargs.get("json", {}).get("id"), archived)
                        self.assertNotEqual(
                            kwargs.get("json", {}).get("snippet", {}).get("playlistId"), archived
                        )
                    return result

                result = publish_plan(
                    provider.plan,
                    request,
                    provider.guard,
                    provider.state,
                    provider.progress.append,
                    wait=lambda delay: None,
                )
                self.assertEqual(result["tracks"], 3)
                self.assertEqual(provider.saved["playlistId"], PLAYLIST)
                self.assertFalse(provider.saved.get("adopted", False))
                self.assertEqual(provider.writes("playlists"), [("POST", "playlists")])

    def test_unregistered_same_title_still_blocks_creation_beside_archive(self):
        provider = Provider(creating=True)
        provider.saved["archivedPlaylistIds"] = ["PLhistorical001"]
        provider.metadata = {
            "id": PLAYLIST,
            "snippet": {
                "channelId": "owner",
                "title": provider.plan["title"],
                "description": "unproven current identity",
            },
        }
        with self.assertRaisesRegex(ReconciliationRequired, "youtube_existing_identity_ambiguous"):
            provider.run()
        self.assertEqual(provider.writes(), [])

    def test_archive_cannot_resolve_unknown_creation_or_allow_resend(self):
        provider = Provider(creating=True)
        provider.saved.update(
            sent=True,
            archivedPlaylistIds=[PLAYLIST],
            creationMetadata={
                "title": provider.plan["title"],
                "description": provider.plan["description"],
            },
        )
        provider.metadata = {
            "id": PLAYLIST,
            "snippet": {"channelId": "owner", **provider.saved["creationMetadata"]},
        }
        before = copy.deepcopy(provider.saved)
        with self.assertRaisesRegex(ReconciliationRequired, "youtube_create_unknown_no_resend"):
            provider.run()
        self.assertEqual(provider.saved, before)
        self.assertEqual(provider.writes(), [])

    def test_malformed_archive_policy_refuses_before_writes(self):
        for value in [None, "PLhistorical001", ["bad"], [123]]:
            provider = Provider(creating=True)
            provider.saved["archivedPlaylistIds"] = value
            with (
                self.subTest(value=value),
                self.assertRaisesRegex(ReconciliationRequired, "youtube_invalid_archive_policy"),
            ):
                provider.run()
            self.assertEqual(provider.writes(), [])

    def test_fifty_new_front_tracks_retain_old_suffix_within_100_write_budget(self):
        provider = Provider(videos=VIDEOS[50:104])
        provider.plan["videoIds"] = VIDEOS[:104]
        provider.plan["sourceTracks"] = 104
        result = provider.run(quota_limit=5000)
        self.assertEqual(result["tracks"], 104)
        self.assertEqual(len(provider.writes()), 50)
        self.assertFalse(any(method == "DELETE" for method, _ in provider.writes()))
        self.assertLess(provider.progress[-1]["quotaUsed"], 3000)

    def test_retained_suffix_unknown_insert_recovers_without_resending(self):
        provider = Provider(videos=VIDEOS[1:3])
        provider.unknown = "insert"
        with self.assertRaises(TimeoutError):
            provider.run()
        self.assertEqual(provider.saved["pendingInsert"]["beforeIds"], VIDEOS[1:3])
        self.assertEqual(provider.run()["tracks"], 3)
        self.assertEqual(len(provider.writes()), 1)

    def test_exact_existing_playlist_is_noop(self):
        provider = Provider(videos=VIDEOS[:3])
        self.assertEqual(provider.run()["tracks"], 3)
        self.assertEqual(provider.writes(), [])
        self.assertTrue(provider.progress[-1]["complete"])

    def test_repair_order_duplicates_and_extras_preserves_matching_prefix(self):
        provider = Provider(videos=[VIDEOS[0], VIDEOS[2], VIDEOS[2], VIDEOS[3]])
        provider.run()
        self.assertEqual([item["video"] for item in provider.items], VIDEOS[:3])
        self.assertEqual(len([call for call in provider.writes() if call[0] == "DELETE"]), 2)
        self.assertIsNone(provider.saved["pendingInsert"])

    def test_unknown_create_recovers_exact_marker_without_resend(self):
        provider = Provider(creating=True)
        provider.unknown = "create"
        with self.assertRaises(TimeoutError):
            provider.run()
        provider.plan["title"] = "Newer publication title 2027"
        provider.plan["description"] = "Newer publication description"
        provider.run()
        self.assertEqual(provider.writes("playlists").count(("POST", "playlists")), 1)
        self.assertEqual(provider.metadata["snippet"]["title"], provider.plan["title"])
        self.assertTrue(provider.progress[-1]["complete"])

    def test_unknown_create_absent_or_multiple_fails_closed(self):
        provider = Provider(creating=True)
        provider.saved["sent"] = True
        with self.assertRaises(ReconciliationRequired):
            provider.run()
        self.assertEqual(provider.writes(), [])
        provider.saved["sent"] = False
        provider.unknown = "create"
        with self.assertRaises(TimeoutError):
            provider.run()
        provider.duplicate_discovery = True
        with self.assertRaises(ReconciliationRequired):
            provider.run()
        self.assertEqual(provider.writes("playlists").count(("POST", "playlists")), 1)

    def test_creation_readback_then_id_persistence_loss_recovers(self):
        provider = Provider(creating=True)
        provider.fail_bind = True
        with self.assertRaises(RuntimeError):
            provider.run()
        provider.fail_bind = False
        provider.run()
        self.assertEqual(provider.writes("playlists").count(("POST", "playlists")), 1)

    def test_unknown_insert_success_is_confirmed_not_resent(self):
        provider = Provider()
        provider.unknown = "insert"
        with self.assertRaises(TimeoutError):
            provider.run()
        self.assertIsNotNone(provider.saved["pendingInsert"])
        provider.run()
        self.assertEqual(
            len([call for call in provider.writes() if call == ("POST", "playlistItems")]), 3
        )
        self.assertEqual([item["video"] for item in provider.items], VIDEOS[:3])

    def test_lease_loss_after_intent_prevents_call_and_leaves_ambiguity_fenced(self):
        for creating, action in ((True, "reserve"), (False, "insert")):
            provider = Provider(creating=creating)

            def store(name, payload=None):
                result = provider.state(name, payload)
                if name == action:
                    provider.lost = True
                return result

            with self.assertRaises(RuntimeError):
                publish_plan(
                    provider.plan, provider.request, provider.guard, store, provider.progress.append
                )
            self.assertEqual(provider.writes(), [])
            provider.lost = False
            with self.assertRaises(ReconciliationRequired):
                provider.run()
            self.assertEqual(provider.writes(), [])

    def test_delayed_unknown_insert_blocks_until_observed(self):
        provider = Provider()
        provider.unknown = "insert"
        provider.delayed = True
        with self.assertRaises(TimeoutError):
            provider.run()
        writes = provider.writes()[:]
        with self.assertRaises(ReconciliationRequired):
            provider.run()
        self.assertEqual(provider.writes(), writes)
        provider.items.append(provider.delayed_insert)
        provider.delayed = False
        provider.run()
        self.assertEqual([item["video"] for item in provider.items], VIDEOS[:3])

    def test_unknown_insert_resolves_before_newer_plan_repairs_content(self):
        provider = Provider()
        provider.unknown = "insert"
        with self.assertRaises(TimeoutError):
            provider.run()
        provider.plan["videoIds"] = VIDEOS[3:5]
        provider.run()
        self.assertEqual([item["video"] for item in provider.items], VIDEOS[3:5])

    def test_missing_or_misordered_insert_ack_does_not_claim_success(self):
        for attribute in ("drop_insert", "wrong_order"):
            provider = Provider(videos=VIDEOS[:1])
            setattr(provider, attribute, True)
            with self.assertRaises(ReconciliationRequired):
                provider.run()
            self.assertFalse(provider.progress[-1]["complete"])
            self.assertIsNotNone(provider.saved["pendingInsert"])
            calls = provider.writes()[:]
            with self.assertRaises(ReconciliationRequired):
                provider.run()
            self.assertEqual(calls, provider.writes())

    def test_metadata_unknown_and_delete_unknown_reconcile(self):
        provider = Provider(videos=VIDEOS[:3])
        provider.metadata["snippet"]["title"] = "Old 2027"
        provider.unknown = "metadata"
        with self.assertRaises(TimeoutError):
            provider.run()
        provider.run()
        self.assertEqual(provider.writes("playlists"), [("PUT", "playlists")])
        provider.items.append({"id": "extra", "video": VIDEOS[3]})
        provider.unknown = "delete"
        with self.assertRaises(TimeoutError):
            provider.run()
        provider.run()
        self.assertEqual(provider.writes("playlistItems"), [("DELETE", "playlistItems")])

    def test_quota_partial_progress_resumes_without_duplicates(self):
        provider = Provider()
        with self.assertRaises(QuotaBoundReached):
            provider.run(quota_limit=60)
        self.assertFalse(provider.progress[-1]["complete"])
        self.assertLessEqual(provider.progress[-1]["quotaUsed"], 60)
        provider.run()
        self.assertEqual(len([call for call in provider.writes() if call[0] == "POST"]), 3)
        self.assertTrue(provider.progress[-1]["complete"])

    def test_time_bound_ends_a_run_before_the_next_write_and_the_next_run_continues(self):
        provider = Provider(creating=True)
        provider.plan.update(videoIds=VIDEOS[:12], sourceTracks=12)
        seconds, answer = 480, provider.request

        def request(method, url, **kwargs):
            nonlocal seconds
            seconds += 100 if url.endswith("/playlistItems") and method == "POST" else 0
            return answer(method, url, **kwargs)

        provider.request = request
        starts = iter([0])  # The first run has no time left when it wants to create the playlist.
        for finished in (0, 5, 10):
            with self.assertRaisesRegex(NamedFailure, "^youtube_time_bound_reached$"):
                provider.run(clock=lambda: next(starts, seconds))
            self.assertEqual(provider.saved["sent"], finished > 0)
            self.assertIsNone(provider.saved["pendingInsert"])
            self.assertEqual([item["video"] for item in provider.items], VIDEOS[:finished])
            self.assertEqual(provider.progress[-1]["verifiedTracks"], finished)
        self.assertEqual(provider.run(clock=lambda: seconds)["tracks"], 12)
        self.assertEqual(len(provider.writes("playlistItems")), 12)

    def test_pagination_checks_complete_order_and_hidden_extras(self):
        provider = Provider(videos=VIDEOS[:104])
        provider.plan["videoIds"] = VIDEOS[:103]
        provider.plan["sourceTracks"] = 103
        provider.run()
        self.assertEqual(len(provider.items), 103)
        self.assertEqual(provider.writes(), [("DELETE", "playlistItems")])

    def test_wrong_owner_and_lease_loss_prevent_mutations(self):
        provider = Provider()
        provider.metadata["snippet"]["channelId"] = "other-owner"
        with self.assertRaises(ReconciliationRequired):
            provider.run()
        self.assertEqual(provider.writes(), [])
        provider.lost = True
        with self.assertRaises(RuntimeError):
            provider.run()
        self.assertEqual(provider.writes(), [])

    def test_missing_pages_and_wrong_final_metadata_fail_closed(self):
        provider = Provider(videos=VIDEOS[:3])

        def incomplete(method, url, **kwargs):
            result = provider.request(method, url, **kwargs)
            if method == "GET" and url.endswith("/playlistItems"):
                result["pageInfo"]["totalResults"] += 1
            return result

        with self.assertRaises(ReconciliationRequired):
            publish_plan(
                provider.plan, incomplete, provider.guard, provider.state, provider.progress.append
            )
        self.assertEqual(provider.writes(), [])
        reads = 0

        def wrong_final(method, url, **kwargs):
            nonlocal reads
            result = provider.request(method, url, **kwargs)
            if method == "GET" and url.endswith("/playlists"):
                reads += 1
                if reads == 2:
                    result["items"][0]["snippet"]["title"] = "Unexpected metadata"
            return result

        with self.assertRaises(ReconciliationRequired):
            publish_plan(
                provider.plan, wrong_final, provider.guard, provider.state, provider.progress.append
            )
        self.assertFalse(provider.progress[-1]["complete"])

    def test_large_worker_plan_resumes_full_order_after_quota_without_replaying_insert(self):
        from playlist_worker_rpc import execute

        source = song_report(1472)
        original = copy.deepcopy(source)
        ids = [f"{i:011}" for i in range(1472)]
        provider = Provider(videos=ids[1:])
        with (
            patch("youtube_music_transfer.load_ytmusic", return_value=object()),
            patch("youtube_music_transfer.search_youtube_track",
                  side_effect=[{"videoId": video} for video in ids]) as search,
        ):
            plan = execute("discover-youtube", source)
        self.assertEqual(source, original)
        self.assertEqual(search.call_count, len(ids))
        self.assertEqual(plan["sourceTracks"], len(ids))
        self.assertEqual(plan["videoIds"], ids)
        self.assertEqual([m["title"] for m in plan["matches"]], [f"Song {i}" for i in range(1472)])
        self.assertEqual([m["videoId"] for m in plan["matches"]], ids)
        self.assertEqual(plan["artists"], 295)
        self.assertEqual(plan["eligibleArtists"], 295)

        provider.plan = copy.deepcopy(plan)
        provider.metadata["snippet"]["description"] = plan["description"]
        # 2 identity reads + 30 pages + one insert. No budget left for confirmation.
        with self.assertRaises(QuotaBoundReached):
            provider.run(quota_limit=82)
        self.assertEqual(provider.progress[-1], {
            "verifiedTracks": 0, "totalTracks": len(ids), "quotaUsed": 82, "complete": False,
        })
        intent = provider.saved["pendingInsert"]
        self.assertEqual(intent["beforeIds"], ids[1:])
        self.assertEqual(intent["expectedIds"], ids)
        self.assertEqual(provider.run()["tracks"], len(ids))
        self.assertIsNone(provider.saved["pendingInsert"])
        self.assertTrue(provider.progress[-1]["complete"])
        self.assertEqual(provider.writes(), [("POST", "playlistItems")])
        self.assertEqual(provider.plan, plan)

    def test_long_search_continues_over_several_runs_without_repeating_a_song(self):
        source = song_report(1472)
        seconds, searched = 0, []

        def search(query):
            nonlocal seconds
            seconds += 0.5
            searched.append(query["label"])
            number = int(query["title"].removeprefix("Song "))
            # Some songs have no result, and some return the video of an earlier song.
            return {"videoId": f"{number - (number % 7 == 0):011}"} if number % 5 else None

        def run(**options):
            return discover_plan(source, search, clock=lambda: seconds, **options)

        uninterrupted = run(budget=10_000)
        self.assertEqual(len(searched), 1472)
        searched.clear()
        runs = 1
        while "discoveryCheckpoint" in (reply := run()):
            source["discoveryCheckpoint"] = json.loads(json.dumps(reply["discoveryCheckpoint"]))
            self.assertEqual(len(searched), 240 * runs)
            runs += 1
        self.assertEqual(runs, 7)
        self.assertEqual(len(searched), len(set(searched)))
        self.assertEqual(reply, uninterrupted)

    def test_failed_search_keeps_the_finished_songs(self):
        source = song_report(3)
        broken, searched = ["Song 1"], []

        def search(query):
            searched.append(query["title"])
            if query["title"] in broken:
                raise NamedFailure("youtube_search_unavailable")
            return {"videoId": query["title"].removeprefix("Song ").zfill(11)}

        reply = discover_plan(source, search)
        self.assertEqual(reply, {"discoveryCheckpoint": {"Act 0 - Song 0": "00000000000"}})
        source.update(reply)
        # No progress at all is an ordinary failure with a growing delay.
        with self.assertRaisesRegex(NamedFailure, "youtube_search_unavailable"):
            discover_plan(source, search)
        broken.clear()
        plan = discover_plan(source, search)
        self.assertEqual(plan["videoIds"], ["00000000000", "00000000001", "00000000002"])
        self.assertEqual(searched, ["Song 0", "Song 1", "Song 1", "Song 1", "Song 2"])

    def test_large_report_bounds_reject_before_search_or_provider_access(self):
        source = song_report(5000)
        ids = [f"{i:011}" for i in range(5000)]
        videos = iter(ids)
        plan = discover_plan(source, search=lambda query: {"videoId": next(videos)})
        self.assertEqual(plan["videoIds"], ids)
        source["sourceReport"]["report"][-1]["tracks"].append("Act 4995 - Extra")
        too_many_artists = song_report(1001)
        too_many_artists["sourceReport"]["report"] = [
            {"artist": f"Act {i}", "tracks": [f"Act {i} - Song"]} for i in range(1001)
        ]
        for invalid in (song_report(0), source, too_many_artists):
            with self.assertRaisesRegex(ValueError, "Invalid YouTube source report"):
                discover_plan(invalid, search=lambda query: self.fail("unexpected search"))
        provider = Provider()
        for invalid in (ids + ["00000005000"], ids[:-1] + [ids[0]], ids[:-1] + ["invalid"]):
            provider.plan.update(videoIds=invalid, sourceTracks=len(invalid))
            with self.assertRaisesRegex(ValueError, "Invalid YouTube video plan"):
                provider.run()
        self.assertEqual(provider.calls, [])

    def test_discovery_uses_report_order_and_no_mapping_or_credentials(self):
        report = {
            "playlist_name": "Festival",
            "festival": "Festival",
            "report": [
                {"artist": "Artist", "tracks": ["Artist - One", "Artist - Two", "Artist - Three"]}
            ],
        }
        with patch.dict(
            os.environ, {"YOUTUBE_MUSIC_PLAYLIST_IDS": '{"synthetic":"PLwrong00000"}'}, clear=True
        ):
            plan = discover_plan(
                {
                    "sourceReport": report,
                    "slug": "synthetic",
                    "editionYear": 2027,
                    "expectedUrl": "",
                },
                search=lambda query: {
                    "videoId": VIDEOS[0 if query["title"] in ("One", "Two") else 1]
                },
            )
        self.assertEqual(plan["videoIds"], VIDEOS[:2])
        self.assertEqual(plan["expectedUrl"], "")
        self.assertEqual(plan["sourceTracks"], 3)
        self.assertEqual(plan["eligibleArtists"], 1)

    def test_discovery_classifies_only_unmatched_lineup_artists(self):
        report = {'playlist_name': 'Festival', 'report': [
            {'artist': 'First', 'tracks': ['First - One']},
            {'artist': 'Duplicate', 'tracks': ['Duplicate - Two']},
            {'artist': 'No Match', 'tracks': ['No Match - Three']},
            {'artist': 'Later Match', 'tracks': ['Later Match - Four', 'Later Match - Five']},
            {'artist': 'Ineligible', 'tracks': []},
        ]}
        def search(query):
            if query['title'] == 'Three':
                return None
            return {'videoId': VIDEOS[1 if query['title'] == 'Five' else 0]}
        plan = discover_plan(
            {"sourceReport": report, "slug": "synthetic", "editionYear": 2027, "expectedUrl": ""},
            search=search,
        )
        self.assertEqual(plan['eligibleArtists'], 4)
        self.assertEqual(plan['artists'], 2)
        self.assertEqual(plan['unmatchedReasons'], {'duplicateTrack': 1, 'noEligibleTrack': 1})
        self.assertEqual(
            [(match['artist'], match['title'], match['videoId']) for match in plan['matches']],
            [('First', 'One', VIDEOS[0]), ('Duplicate', 'Two', None), ('No Match', 'Three', None),
             ('Later Match', 'Four', None), ('Later Match', 'Five', VIDEOS[1])],
        )
        with self.assertRaises(NoVerifiedSongs) as empty:
            discover_plan(
                {"sourceReport": report, "slug": "synthetic", "editionYear": 2027, "expectedUrl": ""},
                search=lambda query: None,
            )
        self.assertEqual(failure_diagnostic(empty.exception), "youtube_discovery_empty")

    def test_discovery_keeps_the_reason_of_each_source_song(self):
        report = {'playlist_name': 'Festival', 'report': [
            {'artist': 'First', 'tracks': ['First - One', 'First - Two'], 'choice_log': [
                {'source': 'setlist.fm', 'skip': 'bad_version'},
                {'source': 'setlist.fm', 'name': 'One'},
                {'source': 'spotify-fallback', 'name': 'Two'},
            ]},
            {'artist': 'Old Report', 'tracks': ['Old Report - Three']},
        ]}
        ids = iter(VIDEOS)
        plan = discover_plan(
            {"sourceReport": report, "slug": "synthetic", "editionYear": 2027, "expectedUrl": ""},
            search=lambda query: {'videoId': next(ids)},
        )
        self.assertEqual(
            [match['source'] for match in plan['matches']], ['setlist.fm', 'spotify-fallback', None]
        )

    def test_cli_failure_is_sanitized(self):
        script = Path(__file__).parents[1] / "scripts/spotify_gmm_2026/youtube_playlist_plan.py"
        with tempfile.TemporaryDirectory() as directory:
            input_path = Path(directory) / "input.json"
            input_path.write_text(json.dumps({"sensitive": "SENSITIVE_PROVIDER_ID"}))
            result = subprocess.run(
                [
                    sys.executable,
                    str(script),
                    "apply",
                    str(input_path),
                    str(Path(directory) / "output.json"),
                ],
                capture_output=True,
                text=True,
                env={
                    "PATH": os.environ.get("PATH", ""),
                    "YOUTUBE_MUSIC_CREDENTIALS_FILE": "must-not-read",
                    "YOUTUBE_MUSIC_OAUTH_FILE": "must-not-read",
                },
            )
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(result.stderr, "youtube_plan_failed\n")
        self.assertEqual(result.stdout, "")


if __name__ == "__main__":
    unittest.main()
