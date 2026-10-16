/** Failure-safe sequential startup and cleanup for owned browser-gate resources. */

export async function closeTrackedResources(resources, close) {
  const started = resources.splice(0);
  await Promise.allSettled(started.map((resource) => close(resource)));
}

export async function startTrackedResources(start, inputs, resources, close) {
  try {
    for (const input of inputs) resources.push(await start(input));
    return resources;
  } catch (error) {
    await closeTrackedResources(resources, close);
    throw error;
  }
}
