import json

from .service import OneYesError


MODES = {"是非判断": "noul", "选择方案": "choice", "标准评分": "score"}


def question_for(mode, instructions, criteria):
    if mode not in MODES or not instructions.strip():
        raise OneYesError("请选择判断方式并填写要判断的问题")
    question = {"type": MODES[mode], "instructions": instructions.strip()}
    if question["type"] != "noul":
        lines = [line.strip() for line in criteria.splitlines() if line.strip()]
        if len(lines) < 2 or len(set(lines)) != len(lines):
            raise OneYesError("请填写至少两个不同的选项或评分等级，每行一个，不要重复")
        question["criteria"] = {line: line for line in lines} if question["type"] == "choice" else lines
    return question


def probability(value):
    return type(value) in (int, float) and 0 <= value <= 1


def read_decision(response, question):
    invalid = OneYesError("JEV 返回的决策结果不完整，请核对模型和分组，不会自动重发请求")
    if not isinstance(response, dict) or not isinstance(response.get("model"), str) or not response["model"].strip():
        raise invalid
    answers = response.get("answers")
    answer = answers.get("decision") if isinstance(answers, dict) else None
    kind = question["type"]
    if not isinstance(answer, dict) or answer.get("type") != kind:
        raise invalid
    if kind == "noul":
        value = answer.get("noul")
        if not probability(value):
            raise invalid
        result = f"“是”的概率 {value:.1%}"
        details = {"type": kind, "noul": value}
    else:
        criteria = question["criteria"]
        labels = criteria if kind == "choice" else {str(i): line for i, line in enumerate(criteria)}
        probabilities = answer.get("probabilities")
        confidence = answer.get("confidence")
        if not probability(confidence) or not isinstance(probabilities, dict) or probabilities.keys() != labels.keys() or not all(map(probability, probabilities.values())):
            raise invalid
        details = {"type": kind, "confidence": confidence, "probabilities": probabilities}
        if kind == "choice":
            result = answer.get("choice")
            if not isinstance(result, str) or result not in labels:
                raise invalid
            value = confidence
            details["choice"] = result
        else:
            value = answer.get("score")
            if type(value) not in (int, float) or not 0 <= value <= len(labels) - 1 or answer.get("legend") != labels:
                raise invalid
            result = f"{value} / {len(labels) - 1}"
            details.update(score=value, legend=labels)
    return result, float(value), json.dumps({"model": response["model"], "answer": details}, ensure_ascii=False)


async def decide(client, model, state, instructions, mode, criteria=""):
    if not model.lower().startswith("jev-"):
        raise OneYesError("请从 TypeSafe / JEV 分组选择决策模型")
    if not state.strip():
        raise OneYesError("请填写待判断的内容或连接文字节点")
    question = question_for(mode, instructions, criteria)
    response = await client.generate("jev", "/systemone", {"model": model, "state": state, "questions": {"decision": question}})
    return read_decision(response, question)
