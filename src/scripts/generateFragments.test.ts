import { buildSchema, Kind, parse, print, validate, visit } from "graphql";

import { countRouterFields, prepareOperation } from "./generateFragments";

const schema = buildSchema(`
  type Token { id: ID! parent: Token }
  type Pair { id: ID! }
  union Asset = Pair | Token
  type Query { token: Token pair: Pair asset: Asset }
`);

function ids(count: number) {
  return Array.from({ length: count }, (_, i) => `f${i}: id`).join(" ");
}

describe("Cosmo field count", () => {
  it("counts identifiers inside braces except the name after a spread", () => {
    expect(
      countRouterFields(`
      query Lookup($id: ID!) {
        item: lookup(id: $id) {
          ... on Token { ...Details }
        }
      }
      fragment Details on Token { id }
    `),
    ).toBe(6);
  });

  it("allows exactly 3500 fields", () => {
    const source = `query Limit { token { id ${ids(1749)} } }`;
    expect(prepareOperation(schema, "Limit", source, false)).toBe(source);
  });

  it.each([true, false])(
    "rejects a document over the limit (override %s)",
    (override) => {
      const source = `query TooLarge { token { ${ids(1750)} } }`;
      expect(() =>
        prepareOperation(schema, "TooLarge", source, override),
      ).toThrow(/TooLarge.*3501.*3500/);
    },
  );
});

describe("fragment extraction", () => {
  it("preserves small operations and manual overrides", () => {
    const small = "query Small { token { id } other: token { id } }";
    expect(prepareOperation(schema, "Small", small, false)).toBe(small);
    const large = ids(800);
    const override = `query Custom { token { ${large} } other: token { ${large} } }`;
    expect(prepareOperation(schema, "Custom", override, true)).toBe(override);
  });

  it("shares exact selections only on the same type, including union members", () => {
    const fields = ids(550);
    const source = `query Assets {
      token { ${fields} parent { id } }
      pair { ${fields} }
      asset { ... on Token { ${fields} } }
      other: token { ${fields} }
    }`;
    const result = prepareOperation(schema, "Assets", source, false);
    const document = parse(result);
    const [operation, fragment] = document.definitions;
    if (fragment.kind !== Kind.FRAGMENT_DEFINITION)
      throw new Error("Missing fragment");
    expect(fragment.typeCondition.name.value).toBe("Token");
    expect(validate(schema, document)).toEqual([]);
    const expanded = visit(operation, {
      SelectionSet(node) {
        if (node.selections[0].kind === Kind.FRAGMENT_SPREAD)
          return fragment.selectionSet;
      },
    });
    expect(print(expanded)).toEqual(print(parse(source).definitions[0]));
  });

  it("rejects an operation that still exceeds the limit after extraction", () => {
    const fields = ids(1750);
    const source = `query Large { token { ${fields} } other: token { ${fields} } }`;
    expect(() => prepareOperation(schema, "Large", source, false)).toThrow(
      /Large.*3503.*3500/,
    );
  });
});
