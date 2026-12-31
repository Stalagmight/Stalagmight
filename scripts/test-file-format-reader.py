"""Exercise the published Python reader against the documented v2 example."""

import json
import tempfile
import unittest
from pathlib import Path


SPEC = (Path(__file__).resolve().parents[1] / "docs/file-format.md").read_text(
    encoding="utf-8"
)
READER = SPEC.split("## 10. ", 1)[1].split("```python\n", 1)[1].split("```", 1)[0]
EXAMPLE = SPEC.split("<!-- example:begin -->", 1)[1].split("```json\n", 1)[1].split("```", 1)[0]


class ReaderTest(unittest.TestCase):
    def setUp(self):
        namespace = {}
        exec(READER, namespace)
        self.read = namespace["read_stalx"]
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "example.stalx"

    def test_complete_example(self):
        self.path.write_bytes(EXAMPLE.encode())
        doc, stations, lines, _, read_only = self.read(self.path)
        self.assertFalse(read_only)
        self.assertEqual(len(stations), 7)
        self.assertEqual([len(line["shots"]) for line in lines], [3, 1, 1])
        self.assertEqual(lines[0]["shots"][0]["credit"], doc["credits"][0])
        self.assertIsNone(lines[0]["shots"][2]["credit"])

    def test_solver_one_average_azimuth(self):
        for pair, expected in (((512.2, 332.2), 242.20000000000005), ((-1e308, 1e308), 0.0)):
            with self.subTest(pair=pair):
                doc = json.loads(EXAMPLE)
                doc["lines"][1][3:5] = pair
                self.path.write_text(json.dumps(doc), encoding="utf-8")
                _, _, lines, _, _ = self.read(self.path)
                shot = lines[0]["shots"][0]
                self.assertEqual((shot["azimuth_in"], shot["azimuth_out"]), pair)
                self.assertEqual(shot["average_azimuth"], expected)

    def test_invalid_credited_person(self):
        for person in ({}, {"name": None}, {"name": 1}):
            with self.subTest(person=person):
                doc = json.loads(EXAMPLE)
                doc["credits"][0]["surveyors"] = [person]
                self.path.write_text(json.dumps(doc), encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "name"):
                    self.read(self.path)

    def test_credit_limit_combines_both_roles(self):
        for inline in (False, True):
            with self.subTest(inline=inline):
                doc = json.loads(EXAMPLE)
                team = {
                    "surveyors": [{"name": f"S{i}"} for i in range(256)],
                    "explorers": [{"name": f"E{i}"} for i in range(256)],
                }
                if inline:
                    doc["lines"][0]["credit"] = team
                else:
                    doc["credits"][0] = team
                self.path.write_text(json.dumps(doc), encoding="utf-8")
                self.read(self.path)
                team["explorers"].append({"name": "Extra"})
                self.path.write_text(json.dumps(doc), encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "512 people"):
                    self.read(self.path)

    def test_credit_text_byte_limits(self):
        for field in ("name", "email"):
            for value, valid in (("é" * 256, True), ("é" * 256 + "x", False), (123, False)):
                with self.subTest(field=field, valid=valid):
                    doc = json.loads(EXAMPLE)
                    doc["credits"][0]["surveyors"][0][field] = value
                    self.path.write_text(json.dumps(doc), encoding="utf-8")
                    if valid:
                        self.read(self.path)
                    else:
                        with self.assertRaisesRegex(ValueError, field):
                            self.read(self.path)

    def test_invalid_settings(self):
        for settings in (None, 3, [], "azimuth"):
            with self.subTest(settings=settings):
                doc = json.loads(EXAMPLE)
                doc["settings"] = settings
                self.path.write_text(json.dumps(doc), encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "settings"):
                    self.read(self.path)

    def test_invalid_hand_move(self):
        for move in (None, 3, "1234", [1, 2, 3], [1, 2, 3, 4, 5]):
            with self.subTest(move=move):
                doc = json.loads(EXAMPLE)
                doc["lines"][0]["hand"] = [move]
                self.path.write_text(json.dumps(doc), encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "hand move"):
                    self.read(self.path)

    def test_invalid_line_color(self):
        for fields in ({}, {"color": None}, {"color": False}):
            with self.subTest(fields=fields):
                doc = json.loads(EXAMPLE)
                header = doc["lines"][0]
                del header["color"]
                header.update(fields)
                self.path.write_text(json.dumps(doc), encoding="utf-8")
                with self.assertRaisesRegex(ValueError, "color"):
                    self.read(self.path)


if __name__ == "__main__":
    unittest.main()
