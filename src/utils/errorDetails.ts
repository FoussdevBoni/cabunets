function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function getErrorDetails(error: unknown) {
  const value = isObject(error) ? error : {};
  const response = isObject(value.response) ? value.response : undefined;
  const raw = response && isObject(response.data) ? response.data : {};
  const order = isObject(raw.order) ? raw.order : undefined;
  return {
    message: typeof value.message === "string" ? value.message : "",
    error: typeof value.error === "string" ? value.error : undefined,
    response: response ? {
      status: typeof response.status === "number" ? response.status : undefined,
      data: {
        ...raw,
        message: typeof raw.message === "string" ? raw.message : undefined,
        error: typeof raw.error === "string" ? raw.error : undefined,
        order: order ? {
          id: typeof order.id === "string" ? order.id : undefined,
          _id: typeof order._id === "string" ? order._id : undefined,
        } : undefined,
      },
    } : undefined,
  };
}
