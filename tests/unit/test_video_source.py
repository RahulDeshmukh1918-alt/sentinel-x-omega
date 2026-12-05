import pytest

from backend.app.ai.video_source import VideoSource, VideoSourceError
from backend.app.core.enums import SourceType


def test_missing_file(tmp_path):
    with pytest.raises(VideoSourceError) as exc:
        VideoSource(SourceType.FILE, str(tmp_path / "missing.mp4")).open()
    assert exc.value.code == "SOURCE_NOT_FOUND"


def test_invalid_video_format(tmp_path):
    bogus = tmp_path / "not_a_video.mp4"
    bogus.write_text("this is not a video")
    with pytest.raises(VideoSourceError) as exc:
        VideoSource(SourceType.FILE, str(bogus)).open()
    assert exc.value.code == "INVALID_VIDEO"


def test_unavailable_webcam():
    with pytest.raises(VideoSourceError) as exc:
        VideoSource(SourceType.WEBCAM, "15").open()
    assert exc.value.code == "CAMERA_UNAVAILABLE"


def test_unreachable_stream():
    with pytest.raises(VideoSourceError) as exc:
        VideoSource(SourceType.RTSP, "rtsp://user:secret@127.0.0.1:9/stream", open_timeout_ms=1500).open()
    assert exc.value.code == "CAMERA_UNAVAILABLE"
    assert "secret" not in exc.value.message  # credentials never leak into errors


def test_frames_stride_and_timestamps(sample_video):
    with VideoSource(SourceType.FILE, str(sample_video)) as src:
        assert src.fps == pytest.approx(25.0)
        assert src.frame_count == 250
        assert (src.width, src.height) == (640, 360)
        frames = list(src.frames(stride=10))
    assert [i for i, _, _ in frames[:3]] == [0, 10, 20]
    assert len(frames) == 25
    assert frames[1][1] == pytest.approx(0.4)
    assert frames[0][2].shape == (360, 640, 3)


def test_max_frames_limit(sample_video):
    with VideoSource(SourceType.FILE, str(sample_video)) as src:
        assert len(list(src.frames(stride=1, max_frames=7))) == 7


def test_resources_released(sample_video):
    src = VideoSource(SourceType.FILE, str(sample_video))
    with src:
        assert src._cap is not None
    assert src._cap is None
    src.release()  # idempotent


def test_frames_requires_open(sample_video):
    with pytest.raises(RuntimeError):
        next(VideoSource(SourceType.FILE, str(sample_video)).frames())


def test_display_name_masks_credentials():
    assert VideoSource(SourceType.RTSP, "rtsp://admin:pw@10.0.0.5/live").display_name == "rtsp://***@10.0.0.5/live"


# ---------------------------------------------------------------- playlists (.m3u)
def _clip(path, frames, fps=10.0, value=0):
    import cv2
    import numpy as np
    out = cv2.VideoWriter(str(path), cv2.VideoWriter_fourcc(*"mp4v"), fps, (64, 48))
    for _ in range(frames):
        out.write(np.full((48, 64, 3), value, np.uint8))
    out.release()
    return path


def test_playlist_plays_clips_back_to_back(tmp_path):
    _clip(tmp_path / "a.mp4", 20, fps=10.0)
    _clip(tmp_path / "b.mp4", 10, fps=5.0, value=200)
    (tmp_path / "pl.m3u").write_text("# two clips\na.mp4\n\nb.mp4\n")
    with VideoSource(SourceType.FILE, str(tmp_path / "pl.m3u")) as src:
        assert src.frame_count == 30
        assert src.display_name == "pl.m3u"
        seen = [(i, t, src.clip_name) for i, t, _ in src.frames(stride=5)]
    assert [i for i, _, _ in seen] == [0, 5, 10, 15, 20, 25]          # indices continue across clips
    assert [c for _, _, c in seen] == ["a.mp4"] * 4 + ["b.mp4"] * 2
    assert seen[4][1] == pytest.approx(2.0)                            # b starts after a's 2 s
    assert seen[5][1] == pytest.approx(3.0)                            # 5 frames at 5 fps later


@pytest.mark.parametrize("content,code", [
    ("../outside.mp4\n", "INVALID_VIDEO"),        # entries are confined to the playlist's folder
    ("notes.txt\n", "INVALID_VIDEO"),             # only video files
    ("missing.mp4\n", "SOURCE_NOT_FOUND"),
    ("# nothing\n", "INVALID_VIDEO"),
])
def test_playlist_rejects_bad_entries(tmp_path, content, code):
    sub = tmp_path / "videos"
    sub.mkdir()
    _clip(tmp_path / "outside.mp4", 3)
    (sub / "notes.txt").write_text("x")
    (sub / "pl.m3u").write_text(content)
    with pytest.raises(VideoSourceError) as exc:
        VideoSource(SourceType.FILE, str(sub / "pl.m3u")).open()
    assert exc.value.code == code
