"""Kronos forecast worker.

Reads one JSON request per line on stdin and writes one JSON reply per line on stdout.
The model stays loaded between requests. The device is chosen once, when the process
starts; the Electron side restarts the process to pick up a GPU that appears later.
"""
import argparse
import json
import math
import sys
import time

# Libraries print progress to stdout; the reply channel must carry nothing but replies.
REPLY = sys.stdout
sys.stdout = sys.stderr

MODELS = {
    "mini": ("NeoQuasar/Kronos-mini", "NeoQuasar/Kronos-Tokenizer-2k", 2048),
    "small": ("NeoQuasar/Kronos-small", "NeoQuasar/Kronos-Tokenizer-base", 512),
    "base": ("NeoQuasar/Kronos-base", "NeoQuasar/Kronos-Tokenizer-base", 512),
}
COLUMNS = ["open", "high", "low", "close", "volume"]
# Paths sampled per batch. A thousand paths in one batch does not fit in 24 GB of GPU
# memory with the small model; a hundred does, with room to spare.
BATCH_PATHS = 100


def reply(message):
    REPLY.write(json.dumps(message) + "\n")
    REPLY.flush()


class Worker:
    def __init__(self, torch, pandas, kronos):
        self.torch = torch
        self.pd = pandas
        self.kronos = kronos
        self.device = "cuda" if torch.cuda.is_available() else "cpu"
        self.loaded = None
        self.predictor = None

    def load(self, name):
        if self.loaded == (name, self.device):
            return
        model_id, tokenizer_id, max_context = MODELS[name]
        # One model at a time: dropping the old one first keeps a switch within memory.
        self.predictor = None
        self.loaded = None
        tokenizer = self.kronos.KronosTokenizer.from_pretrained(tokenizer_id)
        model = self.kronos.Kronos.from_pretrained(model_id)
        self.predictor = self.kronos.KronosPredictor(model, tokenizer, device=self.device, max_context=max_context)
        self.loaded = (name, self.device)

    def sample(self, request):
        name = request["model"]
        if name not in MODELS:
            raise ValueError(f"Unknown model {name!r}")
        bars = request["bars"]
        horizon = int(request["horizon"])
        paths = int(request["paths"])
        step = int(request["stepMs"])
        if len(bars) < 2:
            raise ValueError("A forecast needs at least two bars")
        if len(bars) > MODELS[name][2]:
            raise ValueError(f"{name} reads at most {MODELS[name][2]} bars, got {len(bars)}")
        self.load(name)
        pd = self.pd
        frame = pd.DataFrame(bars, columns=["time", *COLUMNS])
        history = pd.Series(pd.to_datetime(frame["time"], unit="ms"))
        last = int(frame["time"].iloc[-1])
        times = [last + step * (i + 1) for i in range(horizon)]
        future = pd.Series(pd.to_datetime(times, unit="ms"))
        # One series repeated with sample_count=1 returns each sampled path on its own;
        # a larger sample_count would average them inside the library.
        closes = []
        while len(closes) < paths:
            count = min(BATCH_PATHS, paths - len(closes))
            frames = self.predictor.predict_batch(
                df_list=[frame[COLUMNS]] * count,
                x_timestamp_list=[history] * count,
                y_timestamp_list=[future] * count,
                pred_len=horizon,
                T=float(request.get("temperature", 1.0)),
                top_p=float(request.get("topP", 0.9)),
                sample_count=1,
                verbose=False,
            )
            closes.extend([float(value) for value in path["close"].to_numpy()] for path in frames)
        if not all(math.isfinite(value) for path in closes for value in path):
            raise ValueError("The model returned a price that is not a number")
        return times, closes

    def handle(self, request):
        started = time.perf_counter()
        try:
            times, closes = self.sample(request)
        except RuntimeError:
            # A GPU that was switched off under a running process fails here. The CPU can
            # still answer; any other failure on the CPU is reported as it is.
            if self.device != "cuda":
                raise
            self.device = "cpu"
            self.predictor = None
            self.loaded = None
            times, closes = self.sample(request)
        return {
            "id": request.get("id"),
            "ok": True,
            "device": self.device,
            "model": request["model"],
            "times": times,
            "closes": closes,
            "seconds": round(time.perf_counter() - started, 3),
        }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--kronos", required=True, help="Folder that holds the Kronos `model` package")
    parser.add_argument("--check", action="store_true", help="Load the smallest model, report the device, and exit")
    args = parser.parse_args()

    sys.path.insert(0, args.kronos)
    import pandas
    import torch
    import model as kronos

    worker = Worker(torch, pandas, kronos)
    if args.check:
        worker.load("mini")
        reply({"ready": True, "device": worker.device, "torch": torch.__version__})
        return
    reply({"ready": True, "device": worker.device, "torch": torch.__version__})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        request = None
        try:
            request = json.loads(line)
            reply(worker.handle(request))
        except Exception as error:  # every failure goes back to the caller that asked
            identifier = request.get("id") if isinstance(request, dict) else None
            reply({"id": identifier, "ok": False, "error": f"{type(error).__name__}: {error}"})


if __name__ == "__main__":
    main()
