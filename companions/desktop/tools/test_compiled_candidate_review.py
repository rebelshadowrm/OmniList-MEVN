import unittest

from compiled_candidate_review import work_eligible


class CompiledCandidateReviewTests(unittest.TestCase):
    def test_creator_path_holds_an_existing_work_owner_or_other_namespace(self):
        row = {"position": 3, "vndbCandidates": ["v10"], "creatorWorks": ["v10"]}
        prior = {"confirmed": {}, "editionReviewIds": [], "candidates": {"VNDB": []}}
        titles = {"harbor station": {"v10": [("official_title", "Harbor Station")]}}

        def eligible(owners, namespaces):
            return work_eligible(row, "v10", prior, "harbor station", "Archive-1700000000", {}, titles,
                                 namespaces, owners)

        self.assertTrue(eligible(set(), {}))
        self.assertFalse(eligible({"v10"}, {}))
        self.assertFalse(eligible(set(), {"archive": {"v11": []}}))
        row["vndbCandidates"].append("v11")
        self.assertFalse(eligible(set(), {}))
