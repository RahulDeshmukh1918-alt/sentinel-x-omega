"""Computer-vision engine: vehicle detection, ByteTrack tracking, fire/smoke models, accident candidates.

Everything in this package is independent of FastAPI and of the database; ``engine.VisionHazardDetector`` is the
single adapter that plugs it into the existing detection pipeline. Heavy imports (torch, ultralytics) happen only in
``models.py`` and ``engine.py`` so the geometry/scoring modules stay cheap to import and test.
"""
