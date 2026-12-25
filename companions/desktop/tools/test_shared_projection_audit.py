import unittest

from shared_projection_audit import F95_PROJECTION_FORMAT, PROJECTION_FORMAT, TARGET_FORMAT, review


def record(entity, *references):
    return {"id": entity, "title": "Fixture Harbor", "kind": "VN",
            "externalRefs": [{"provider": "F95", "domain": "GAME", "externalId": ref} for ref in references]}


class SharedProjectionTests(unittest.TestCase):
    pilot = {"format": TARGET_FORMAT, "targets": [
        {"position": 0, "provider": "F95", "externalId": "932401", "installCount": 1},
        {"position": 1, "provider": "F95", "externalId": "932402", "installCount": 2},
    ]}

    def test_only_exact_shared_ref_is_eligible_and_missing_is_distinct(self):
        rows = review(self.pilot, {"format": PROJECTION_FORMAT, "records": [record("1" * 24, "932401")]})
        self.assertEqual([row["status"] for row in rows], ["eligible_for_review", "not_in_projection"])
        self.assertEqual(rows[0]["canonicalCandidates"], ["1" * 24])
        self.assertEqual([row["status"] for row in review(self.pilot, None)], ["projection_unavailable"] * 2)

    def test_duplicate_canonical_targets_and_shared_records_stay_in_review(self):
        rows = review(self.pilot, {"format": PROJECTION_FORMAT, "records": [
            record("1" * 24, "932401", "932402"), record("2" * 24, "932401"),
        ]})
        self.assertEqual([row["status"] for row in rows], ["competing_canonical_ids", "competing_references"])

    def test_minimal_f95_projection_needs_no_titles_and_preserves_competitors(self):
        projection = {"format": F95_PROJECTION_FORMAT, "records": [
            {"id": "1" * 24, "f95Ids": ["932401", "932402"]},
            {"id": "2" * 24, "f95Ids": ["932401"]},
        ]}
        rows = review(self.pilot, projection)
        self.assertEqual([row["status"] for row in rows], ["competing_canonical_ids", "competing_references"])
        projection["records"][0]["title"] = "Out of scope for this format"
        with self.assertRaises(ValueError):
            review(self.pilot, projection)

    def test_projection_rejects_nonpublic_record_and_reference_fields(self):
        public = record("1" * 24, "932401")
        for candidate in ({**public, "owner": "private"},
                          {**public, "externalRefs": [{**public["externalRefs"][0], "owner": "private"}]}):
            with self.assertRaises(ValueError):
                review(self.pilot, {"format": PROJECTION_FORMAT, "records": [candidate]})


if __name__ == "__main__":
    unittest.main()
