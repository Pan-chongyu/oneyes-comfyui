import json
import unittest
from unittest.mock import Mock

from oneyes.jev import decide
from oneyes.service import OneYesClient, OneYesError


class DecisionTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.client = Mock(spec=OneYesClient)

    async def run_decision(self, answer, mode, criteria=""):
        self.client.generate.return_value = {"model": "jev-1.14.0", "answers": {"decision": {**answer, "extra": "private"}}}
        return await decide(self.client, "jev-latest", "草稿", " 适合交付吗 ", mode, criteria)

    async def test_noul_uses_systemone_and_returns_yes_probability(self):
        result, value, details = await self.run_decision({"type": "noul", "noul": 0.8}, "是非判断", "忽略")
        self.client.generate.assert_awaited_once_with("jev", "/systemone", {
            "model": "jev-latest", "state": "草稿", "questions": {"decision": {"type": "noul", "instructions": "适合交付吗"}},
        })
        self.assertIn("80.0%", result)
        self.assertEqual(value, 0.8)
        self.assertEqual(json.loads(details), {"model": "jev-1.14.0", "answer": {"type": "noul", "noul": 0.8}})

    async def test_choice_returns_label_and_confidence(self):
        answer = {"type": "choice", "choice": "修改", "confidence": 0.9, "probabilities": {"保留": 0.2, "修改": 0.8}}
        result, value, details = await self.run_decision(answer, "选择方案", " 保留 \r\n\n修改")
        self.assertEqual(self.client.generate.await_args.args[2]["questions"]["decision"]["criteria"], {"保留": "保留", "修改": "修改"})
        self.assertEqual((result, value), ("修改", 0.9))
        self.assertEqual(json.loads(details)["answer"], answer)

    async def test_score_keeps_fractional_value_and_ordered_legend(self):
        answer = {"type": "score", "score": 1.7, "confidence": 0.9, "probabilities": {"0": 0.1, "1": 0.1, "2": 0.8}, "legend": {"0": "差", "1": "良", "2": "优"}}
        result, value, details = await self.run_decision(answer, "标准评分", "差\n良\n优")
        self.assertEqual(self.client.generate.await_args.args[2]["questions"]["decision"]["criteria"], ["差", "良", "优"])
        self.assertEqual((result, value), ("1.7 / 2", 1.7))
        self.assertEqual(json.loads(details)["answer"], answer)

    async def test_bad_inputs_do_not_submit(self):
        for args in [
            ("gpt-image-2", "草稿", "问题", "是非判断"),
            ("jev-latest", " ", "问题", "是非判断"),
            ("jev-latest", "草稿", " ", "是非判断"),
            ("jev-latest", "草稿", "问题", "选择方案", "甲\n 甲"),
            ("jev-latest", "草稿", "问题", "标准评分", "一项"),
        ]:
            with self.assertRaises(OneYesError):
                await decide(self.client, *args)
        self.client.generate.assert_not_awaited()

    async def test_inconsistent_results_and_failure_are_not_replayed(self):
        for mode, answer in [
            ("是非判断", {"type": "noul", "noul": True}),
            ("是非判断", {"type": "noul", "noul": 1.5}),
            ("选择方案", {"type": "noul", "noul": 0.5}),
            ("选择方案", {"type": "choice", "choice": "甲", "confidence": 0.5, "probabilities": {"甲": 1}}),
            ("标准评分", {"type": "score", "score": 1, "confidence": 1, "probabilities": {"0": 0, "1": 1}, "legend": {"0": "乙", "1": "甲"}}),
        ]:
            with self.assertRaisesRegex(OneYesError, "结果不完整"):
                await self.run_decision(answer, mode, "甲\n乙")
            self.client.generate.assert_awaited_once()
            self.client.generate.reset_mock()
        self.client.generate.side_effect = OneYesError("连接中断")
        with self.assertRaisesRegex(OneYesError, "连接中断"):
            await decide(self.client, "jev-latest", "草稿", "问题", "是非判断")
        self.client.generate.assert_awaited_once()
