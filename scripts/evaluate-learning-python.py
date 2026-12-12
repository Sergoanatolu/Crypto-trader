"""Optional CPU comparison on exactly the TypeScript benchmark's frozen splits."""
import argparse
import json
from pathlib import Path

import lightgbm as lgb
import numpy as np
import xgboost as xgb
from scipy.optimize import minimize


def sigmoid(z):
    return np.exp(-np.logaddexp(0, -z))


def values(rows):
    return (
        np.array([item["features"] for item in rows], dtype=float),
        np.array([item["y"] for item in rows], dtype=float),
    )


def calibration(probability, labels):
    p = np.clip(probability, 1e-5, 1 - 1e-5)
    margin = np.log(p / (1 - p))

    def objective(params):
        logits = params[0] + params[1] * margin
        return np.mean(np.logaddexp(0, logits) - labels * logits)

    result = minimize(objective, [0, 1], bounds=[(None, None), (0, None)])
    if not result.success:
        raise RuntimeError(result.message)
    return result.x


def report(p, y):
    tp, ap, end = 0, 0.0, 0
    rank = np.argsort(-p)
    ordered, labels = p[rank], y[rank]
    for i, probability in enumerate(ordered):
        if i + 1 < len(ordered) and probability == ordered[i + 1]:
            continue
        hits = np.sum(labels[end:i + 1])
        tp += hits
        ap += tp / (i + 1) * hits
        end = i + 1
    positive = int(np.sum(y))
    return {"count": len(y), "positives": positive, "brier": float(np.mean((p - y) ** 2)),
            "prAuc": float(ap / positive) if positive else None}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--input", type=Path, default=Path("artifacts/v7-python-input.json"))
    parser.add_argument("--output", type=Path, default=Path("docs/validation/v7-python.json"))
    args = parser.parse_args()
    data = json.loads(args.input.read_text(encoding="utf-8"))
    x, y = values(data["train"])
    xc, yc = values(data["calibration"])
    xt, yt = values(data["test"])
    if any(len(np.unique(labels)) < 2 for labels in (y, yc, yt)):
        raise ValueError("Each frozen split must contain both outcomes")
    light = lgb.train({"objective": "binary", "num_leaves": 7, "max_depth": 3, "learning_rate": .04,
                       "min_data_in_leaf": 20, "num_threads": 2, "verbosity": -1}, lgb.Dataset(x, label=y), num_boost_round=100)
    boosted = xgb.train({"objective": "binary:logistic", "max_depth": 3, "eta": .04, "lambda": 4,
                         "nthread": 2, "tree_method": "hist", "seed": 7}, xgb.DMatrix(x, label=y), num_boost_round=100)
    names = {"LightGBM": light.predict, "XGBoost": lambda features: boosted.predict(xgb.DMatrix(features))}
    masks = np.array([item["symbol"] in data["unseen"] for item in data["test"]])
    result = {"source": "Same Binance data and temporal splits as native V7 benchmark", "unseen": data["unseen"],
              "baseline": report(np.full(len(yt), y.mean()), yt), "models": {}}
    for name, predict in names.items():
        baseline = predict(xc)
        intercept, slope = calibration(baseline, yc)
        prob = np.clip(predict(xt), 1e-5, 1 - 1e-5)
        calibrated = sigmoid(intercept + slope * np.log(prob / (1 - prob)))
        result["models"][name] = {"test": report(calibrated, yt),
                                  "unseen": report(calibrated[masks], yt[masks]) if any(masks) else None}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result))


if __name__ == "__main__":
    main()
