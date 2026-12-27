/* Plan 83: doctor names across Latin and Devanagari letters. */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { matchByName } from "../src/modules/ai/tools/names";

const find = (doctors: string[], wanted: string) => matchByName(doctors, (d) => d, wanted);

describe("doctor names (plan 83)", () => {
  const same: Array<[string, string]> = [
    ["Dr. Sharma", "डॉ. शर्मा"],
    ["Dr. Sharma", "डॉक्टर शर्मा"],
    ["Dr. Verma", "डॉ. वर्मा"],
    ["Dr. Varma", "डॉ. वर्मा"],
    ["Dr. Singh", "डॉ. सिंह"],
    ["Dr Rao", "डॉ राव"],
    ["Anita Rao", "अनीता राव"],
    ["Bharat Kumar", "भरत कुमार"],
    ["Rohan Mehta", "रोहन मेहता"],
    ["Kamla Mishra", "कमला मिश्र"],
    ["Deepak Joshi", "दीपक जोशी"],
    ["Pooja Chaudhary", "पूजा चौधरी"],
    ["Vijay Reddy", "विजय रेड्डी"],
    ["Meera Kapoor", "मीरा कपूर"],
    ["Meera", "Mira"],
    ["Agarwal", "Aggarwal"],
  ];
  for (const [a, b] of same) {
    it(`${a} ↔ ${b}`, () => {
      assert.deepEqual(find([a], b), [a]);
      assert.deepEqual(find([b], a), [b]);
    });
  }

  it("every title form is ignored, and a title alone finds nobody", () => {
    for (const title of ["Dr", "Dr.", "Doctor", "doc", "डॉ", "डॉ.", "डॉक्टर", "डाक्टर"]) {
      assert.deepEqual(find(["Dr. Asha Verma"], `${title} वर्मा`), ["Dr. Asha Verma"], title);
      assert.deepEqual(find(["डॉ. वर्मा"], `${title} Verma`), ["डॉ. वर्मा"], title);
      assert.deepEqual(find(["Dr. Asha Verma", "डॉ. वर्मा"], title), [], title);
    }
  });

  it("different names stay different", () => {
    for (const [a, b] of [["Rao", "Ravi"], ["राव", "Ravi"], ["Rao", "रवि"], ["Sharma", "वर्मा"], ["Sharad", "शर्मा"], ["शरद", "शर्मा"], ["Mina", "Mona"], ["Sen", "Sain"]] as const) {
      assert.deepEqual(find([a], b), [], `${a} / ${b}`);
      assert.deepEqual(find([b], a), [], `${b} / ${a}`);
    }
    assert.deepEqual(find(["Anita Rao"], "Kumar"), []);
    assert.deepEqual(find(["Anita Rao"], "Anita Kumar"), []);
  });

  it("several matches are all returned, the exact spelling first", () => {
    assert.deepEqual(find(["Asha Sharma", "Vikram Sharma"], "शर्मा"), ["Asha Sharma", "Vikram Sharma"]);
    assert.deepEqual(find(["Dr. Sharma", "डॉ. शर्मा"], "डॉ. शर्मा"), ["डॉ. शर्मा", "Dr. Sharma"]);
    assert.deepEqual(find(["डॉ. शर्मा", "Dr. Sharma"], "Dr Sharma"), ["Dr. Sharma", "डॉ. शर्मा"]);
  });

  it("the start of a name matches only when nobody has the whole word", () => {
    assert.deepEqual(find(["Ravi Kumar", "Ravindra Jain"], "Ravi"), ["Ravi Kumar"]);
    assert.deepEqual(find(["Asha Sharma"], "Shar"), ["Asha Sharma"]);
    assert.deepEqual(find(["Ravindra Jain", "Ravish Sen"], "Ravi"), ["Ravindra Jain", "Ravish Sen"]);
    assert.deepEqual(find(["Asha Sharma"], "S"), []);
  });
});
