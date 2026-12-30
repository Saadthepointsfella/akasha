/** Public tagged values -> native values. No I/O, evaluation, or engine facts. */
import { assertPublicSchema, PUBLIC_CUSTOM_PARAMETER_SCHEMA, PUBLIC_OPERATION_INTENT_SCHEMA, PUBLIC_IDENTIFIER_SCHEMAS, PublicIntentRefusal, type PublicSchema } from './public-operation-schema-v1';

const types = new Set(['STRING','IDENTIFIER','INTEGER','ENUM','BOOLEAN','REPOSITORY_RELATIVE_PATH','CANONICAL_TARGET','LANGUAGE_EXPRESSION','CONTRACT_PARAMETER_DECLARATION']);
const refuse = (code: string, detail: string): never => { throw new PublicIntentRefusal(code, detail); };
const text: PublicSchema = {type:'string',minLength:1,maxLength:2048};
const obj = (properties: Record<string,PublicSchema>, required=Object.keys(properties)): PublicSchema => ({type:'object',properties,required,additionalProperties:false});
const reference = obj({kind:{const:'PARAM_REF'},parameter:{...text,pattern:'^[A-Za-z][A-Za-z0-9_]{0,63}$'}});
function templateSchema(schema: PublicSchema): PublicSchema {
  const mapped: PublicSchema = {...schema};
  if(schema.properties)mapped.properties=Object.fromEntries(Object.entries(schema.properties).map(([key,child])=>[key,templateSchema(child)]));
  if(schema.items)mapped.items=templateSchema(schema.items);
  if(schema.oneOf)mapped.oneOf=schema.oneOf.map(templateSchema);
  if(schema.anyOf)mapped.anyOf=schema.anyOf.map(templateSchema);
  return {anyOf:[mapped,reference,obj({kind:{const:'LITERAL'},value:schema})]};
}
const stepSchemas = PUBLIC_OPERATION_INTENT_SCHEMA.oneOf!.map(variant => {
  const properties=variant.properties!;
  const fields=Object.fromEntries(Object.entries(properties).filter(([key])=>key!=='operation'&&key!=='target').map(([key,value])=>[key,templateSchema(value)]));
  const targetRef=obj({kind:{const:'SYMBOL'},targetRef:PUBLIC_IDENTIFIER_SCHEMAS.targetRef});
  return obj({stepId:{...text,pattern:'^[a-z][a-z0-9-]{0,63}$'},operation:properties.operation!,language:{enum:['typescript','python','rust']},
    target:{oneOf:[obj({kind:{const:'STATIC_TARGET'},canonicalTarget:targetRef}),obj({kind:{const:'PARAM_TARGET'},parameter:text})]},
    intentTemplate:obj(fields),dependsOn:{type:'array',items:text,maxItems:3,uniqueItems:true}});
});
export const PUBLIC_CUSTOM_DEFINITION_SCHEMA: PublicSchema = obj({
  schema:{enum:['akasha.custom_operation.v2','akasha.custom_operation.v3','akasha.custom_operation.v4']},
  operationId:PUBLIC_IDENTIFIER_SCHEMAS.customOperationId,previousId:PUBLIC_IDENTIFIER_SCHEMAS.customOperationId,
  name:{...text,pattern:'^[a-z][a-z0-9-]{1,63}$'},displayName:{...text,maxLength:96},description:text,
  repositoryIdentity:obj({repositoryId:text,canonicalRootFingerprint:{...text,pattern:'^[0-9A-F]{64}$'}}),
  parameters:{type:'array',maxItems:16,items:obj({name:{...text,pattern:'^[A-Za-z][A-Za-z0-9_]{0,63}$'},type:{enum:[...types]},required:{type:'boolean'},description:text,default:{},enumValues:{type:'array',items:text,minItems:1,maxItems:32,uniqueItems:true},language:{enum:['typescript','python','rust']}},['name','type','required','description'])},
  steps:{type:'array',minItems:1,maxItems:4,items:{oneOf:stepSchemas}},
  metadata:obj({createdBy:{enum:['agent','user']},createdAt:text,schemaVersion:{enum:['2','3','4']}}),
  definitionSha256:{...text,pattern:'^[0-9A-F]{64}$'},
});
export function assertPublicCustomDefinition(definition: unknown): void {
  assertPublicSchema(PUBLIC_CUSTOM_DEFINITION_SCHEMA,definition);
}
export function instantiatePublicCustomIntents(definition: any, bound: Record<string,unknown>): {step:any;intent:any}[] {
  return definition.steps.map((step:any)=>{
    const target=step.target.kind==='STATIC_TARGET'?step.target.canonicalTarget:bound[step.target.parameter];
    const intent={operation:step.operation,target,...resolvePublicCustomTemplate(step.intentTemplate,bound)};
    assertPublicSchema(PUBLIC_OPERATION_INTENT_SCHEMA,intent);
    return {step,intent};
  });
}

export function bindPublicCustomParameters(definition: any, supplied: unknown = {}): Record<string, unknown> {
  assertPublicSchema(PUBLIC_CUSTOM_PARAMETER_SCHEMA, supplied);
  if (!Array.isArray(definition?.parameters) || definition.parameters.length > 16)
    refuse('CUSTOM_OPERATION_SCHEMA_INVALID', 'Expected at most 16 parameter declarations.');
  const parameters = new Map<string, any>();
  for (const p of definition.parameters) {
    if (!p || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(p.name) || !types.has(p.type) || typeof p.required !== 'boolean' || parameters.has(p.name))
      refuse('CUSTOM_OPERATION_SCHEMA_INVALID', 'Invalid or duplicate parameter declaration.');
    parameters.set(p.name, p);
  }
  const input = supplied as Record<string, {type: string; value: unknown}>;
  for (const name of Object.keys(input)) if (!parameters.has(name))
    refuse('CUSTOM_OPERATION_UNKNOWN_PARAMETER', name);
  const bound: Record<string, unknown> = Object.create(null);
  for (const [name, p] of parameters) {
    const tag = Object.hasOwn(input, name) ? input[name] : Object.hasOwn(p, 'default') ? {type:p.type, value:p.default} : undefined;
    if (!tag) {
      if (p.required) refuse('CUSTOM_OPERATION_PARAMETER_MISSING', name);
      continue;
    }
    assertPublicSchema(PUBLIC_CUSTOM_PARAMETER_SCHEMA, {[name]:tag});
    if (tag.type !== p.type) refuse('CUSTOM_OPERATION_PARAMETER_TYPE_MISMATCH', name);
    if (p.type === 'IDENTIFIER' && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(tag.value)))
      refuse('CUSTOM_OPERATION_PARAMETER_TYPE_MISMATCH', name);
    if (p.type === 'ENUM' && (!Array.isArray(p.enumValues) || !p.enumValues.includes(tag.value)))
      refuse('CUSTOM_OPERATION_PARAMETER_TYPE_MISMATCH', name);
    // A canonical target is an issued reference, not a caller's source-location
    // guess or repository-identity envelope. Freshness is checked by the runtime.
    if (p.type === 'CANONICAL_TARGET' && ((tag.value as any)?.kind !== 'SYMBOL' || !Object.hasOwn(tag.value as object, 'targetRef')))
      refuse('CUSTOM_OPERATION_PARAMETER_TYPE_MISMATCH', name);
    bound[name] = structuredClone(tag.value);
  }
  return bound;
}

export function resolvePublicCustomTemplate(value: any, bound: Record<string, unknown>, depth = 0): any {
  if (depth > 32) refuse('PUBLIC_REQUEST_TOO_DEEP', 'Custom template exceeds 32 levels.');
  if (Array.isArray(value)) return value.map(item => resolvePublicCustomTemplate(item,bound,depth+1));
  if (!value || typeof value !== 'object') return value;
  if (value.kind === 'PARAM_REF') {
    if (Object.keys(value).sort().join(',') !== 'kind,parameter' || !Object.hasOwn(bound,value.parameter))
      refuse('CUSTOM_OPERATION_PARAMETER_MISSING', String(value.parameter));
    return structuredClone(bound[value.parameter]);
  }
  if (value.kind === 'LITERAL') {
    if (Object.keys(value).sort().join(',') !== 'kind,value') refuse('CUSTOM_OPERATION_SCHEMA_INVALID','Invalid literal.');
    return structuredClone(value.value);
  }
  return Object.fromEntries(Object.entries(value).map(([key,child]) => [key,resolvePublicCustomTemplate(child,bound,depth+1)]));
}
