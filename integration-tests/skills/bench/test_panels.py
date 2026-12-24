"""Offline checks for the paired workload and reproducible report inputs."""

import unittest

from ._skill_panel import assignments
from .bridge import prepare
from .skill_benchmark import workload, fixture


class Panels(unittest.TestCase):
    def test_sizes(self):
        for panel, size in dict(
            standard=88, dev=176, transfer=420, repeat=144, scale=72
        ).items():
            trials = assignments(panel)
            self.assertEqual(len({t.id for t in trials}), size)
            for t in trials:
                trial = prepare(
                    t.case, t.catalog, "offline", variant=t.variant, expanded=t.expanded
                )
                self.assertEqual(bool(trial["guidance"]), t.variant == "intent")
                self.assertNotIn("answer", trial["skills"][0])

    def test_workflow_routes(self):
        for suite, size in [("p0", 63), ("p0-extended", 180), ("p0-holdout", 61)]:
            tasks = workload(suite)
            self.assertEqual(len(tasks), size)
            self.assertNotEqual(fixture(suite), fixture())
            for task in tasks:
                trial = prepare(task, "full", "offline")
                names = {s["name"] for s in trial["skills"]}
                self.assertEqual(
                    prepare(task, "full", "offline", disabled=True)["skills"], []
                )
                for step in task.steps:
                    self.assertTrue(names.issuperset(step.skills))
                    for route, _ in step.actions:
                        self.assertIn(route, trial["routes"])
