# Stub `TTS` that imports what coqui-tts 0.27.5 imports from Transformers and
# Transformers 5 removed (#1228). It fails unless the stand-in from
# coqui_compat was put in place first.
from transformers.pytorch_utils import isin_mps_friendly  # noqa: F401
