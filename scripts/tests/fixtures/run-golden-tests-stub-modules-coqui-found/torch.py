# Stub `torch`: `isin` for the Coqui stand-in, and no CUDA so the Qwen probe
# resolves "not present".
def isin(elements, test_elements):
    return False


class _Cuda:
    @staticmethod
    def is_available():
        return False


cuda = _Cuda()
