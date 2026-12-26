# Stub `pytest` for the "Coqui found" case in
# scripts/tests/run-golden-tests.Tests.ps1. Once the runner finds an engine it
# runs `python -m pytest` for real; this file is found first on PYTHONPATH, so
# no golden test (and no model load) ever starts. The test expects the marker.
# A plain `import pytest` does nothing, so the test can ask where it resolves.
import sys

if __name__ == "__main__":
    print("STUB-PYTEST-RAN")
    sys.exit(0)
