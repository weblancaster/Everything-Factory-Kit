export function modelFamily(model: string): string {
  const tail = (model.split("/").pop() ?? model).toLowerCase();
  return /^[^-.]+/.exec(tail)?.[0] ?? tail;
}

export function resolveCurrentModel(ctxModel: string | null, userModelDefault: string | null = null): string | null {
  const fromPi = process.env.PI_MODEL?.trim();
  if (fromPi) return fromPi;
  const fromEfk = process.env.EFK_MODEL?.trim();
  if (fromEfk) return fromEfk;
  const fromUser = userModelDefault?.trim();
  if (fromUser) return fromUser;
  const fromCtx = ctxModel?.trim();
  return fromCtx ? fromCtx : null;
}
