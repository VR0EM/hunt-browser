// Does someone who lost access still receive new data on a stream that was already open?
// Works against the demo app in this repo (npm run demo). Copy it and change the paths for your own target.
export default {
  title: "Does C still receive updates after A removes C from the project?",
  program: "demo",
  object: "project 1, created by A",
  // Must answer differently for a logged-in user than for an anonymous visitor.
  session: "GET /api/me",
  steps: [
    { as: "a", request: "GET /api/projects/1" },
    { as: "c", request: "GET /api/projects/1" },
    { as: "a", stream: "/api/projects/1/events" },
    { as: "c", stream: "/api/projects/1/events" },
    // {mark1} becomes a unique text for every run.
    { as: "a", request: "PUT /api/projects/1", json: { text: "{mark1}" } },
    { as: "c", receives: "{mark1}" },
    { as: "a", request: "DELETE /api/projects/1/members/c" },
    { as: "c", request: "GET /api/projects/1", expect: "denied", within: 10 },
    { as: "a", request: "PUT /api/projects/1", json: { text: "{mark2}" } },
    { as: "a", receives: "{mark2}" },
    { as: "c", mustNotReceive: "{mark2}", within: 20 },
  ],
  cleanup: [{ as: "a", request: "PUT /api/projects/1/members/c" }],
};
