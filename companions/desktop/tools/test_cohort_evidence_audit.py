from collections import defaultdict
import unittest

from cohort_evidence_audit import pending_reason


class CohortEvidenceTests(unittest.TestCase):
    def test_other_provider_does_not_create_a_same_provider_collision(self):
        owners = defaultdict(set)
        row = {"candidates": {"F95": ["7"], "VNDB": ["v1"]}, "editionReviewIds": []}
        self.assertEqual(pending_reason(row, owners, 0), "needs_corroboration")
        owners["VNDB", "v1"].add(1)
        self.assertEqual(pending_reason(row, owners, 0), "candidate_used_by_another_group")
        row["candidates"]["VNDB"].append("v2")
        self.assertEqual(pending_reason(row, owners, 0), "competing_candidates")
        row["editionReviewIds"].append("7")
        self.assertEqual(pending_reason(row, owners, 0), "edition_review")


if __name__ == "__main__":
    unittest.main()
