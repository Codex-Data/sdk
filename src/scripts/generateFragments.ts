import {
  type GraphQLSchema,
  Kind,
  Lexer,
  parse,
  print,
  type SelectionSetNode,
  Source,
  stripIgnoredCharacters,
  TokenKind,
  TypeInfo,
  visit,
  visitWithTypeInfo,
} from "graphql";

const FRAGMENT_THRESHOLD = 3000;
const ROUTER_FIELD_LIMIT = 3500;

// Cosmo counts identifiers inside braces, except the name after a spread.
// https://github.com/wundergraph/graphql-go-tools/blob/v2.37.1/v2/pkg/astparser/tokenizer.go#L54-L119
export function countRouterFields(source: string): number {
  const lexer = new Lexer(new Source(source));
  let depth = 0;
  let count = 0;
  for (
    let token = lexer.advance();
    token.kind !== TokenKind.EOF;
    token = lexer.advance()
  ) {
    if (token.kind === TokenKind.BRACE_L) depth++;
    if (token.kind === TokenKind.BRACE_R) depth--;
    if (
      depth > 0 &&
      token.kind === TokenKind.NAME &&
      token.prev?.kind !== TokenKind.SPREAD
    )
      count++;
  }
  return count;
}

type SelectionGroup = {
  type: string;
  selection: string;
  nodes: Set<SelectionSetNode>;
};

function extractFragment(
  schema: GraphQLSchema,
  name: string,
  source: string,
): string {
  const document = parse(source);
  const typeInfo = new TypeInfo(schema);
  const groups = new Map<string, SelectionGroup>();
  visit(
    document,
    visitWithTypeInfo(typeInfo, {
      SelectionSet(node) {
        const type = typeInfo.getParentType()!.name;
        const selection = print(node);
        const key = type + selection;
        let group = groups.get(key);
        if (!group) {
          group = { type, selection, nodes: new Set() };
          groups.set(key, group);
        }
        group.nodes.add(node);
      },
    }),
  );

  let best: SelectionGroup | undefined;
  let savings = 0;
  for (const group of groups.values()) {
    if (group.nodes.size < 2) continue;
    const saved = (group.nodes.size - 1) * countRouterFields(group.selection);
    if (saved > savings) {
      best = group;
      savings = saved;
    }
  }
  if (!best) return source;

  const { type, selection, nodes } = best;
  const fragmentName = `${name}_${type}Fields`;
  const operation = visit(document, {
    SelectionSet(node) {
      if (!nodes.has(node)) return;
      return {
        ...node,
        selections: [
          {
            kind: Kind.FRAGMENT_SPREAD,
            name: { kind: Kind.NAME, value: fragmentName },
          },
        ],
      };
    },
  });
  return stripIgnoredCharacters(
    `${print(operation)}\nfragment ${fragmentName} on ${type} ${selection}`,
  );
}

export function prepareOperation(
  schema: GraphQLSchema,
  name: string,
  source: string,
  isOverride: boolean,
): string {
  let fields = countRouterFields(source);
  if (!isOverride && fields > FRAGMENT_THRESHOLD) {
    source = extractFragment(schema, name, source);
    fields = countRouterFields(source);
  }
  if (fields > ROUTER_FIELD_LIMIT) {
    throw new Error(
      `${name} has ${fields} fields, above the router limit of ${ROUTER_FIELD_LIMIT}. Reduce the selection in src/overrides.`,
    );
  }
  return source;
}
