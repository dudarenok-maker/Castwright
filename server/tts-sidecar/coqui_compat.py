"""Keeps coqui-tts 0.27.5 importable on Transformers 5 (#1228).

Coqui imports `isin_mps_friendly` from `transformers.pytorch_utils`, and
Transformers 5 removed it. Call `prepare_coqui_import()` before every Coqui
import. Stays free of heavy imports at module level: `python -c` probes and
tests import it too.
"""
from __future__ import annotations

import importlib
import logging

log = logging.getLogger(__name__)


def prepare_coqui_import() -> None:
    """Give transformers.pytorch_utils an isin_mps_friendly(elements, test_elements) if it has none.

    It returns torch.isin(elements, test_elements), passed by position: named
    arguments break when test_elements is a plain int (pytorch#126045), and
    Coqui does pass one. Never raises: any error is logged at DEBUG, and the TTS
    import that follows reports the real problem."""
    try:
        pytorch_utils = importlib.import_module("transformers.pytorch_utils")
        if hasattr(pytorch_utils, "isin_mps_friendly"):
            return
        import torch  # noqa: PLC0415

        def isin_mps_friendly(elements, test_elements):
            return torch.isin(elements, test_elements)

        pytorch_utils.isin_mps_friendly = isin_mps_friendly
    except Exception:
        log.debug("Could not prepare transformers for the Coqui import.", exc_info=True)
