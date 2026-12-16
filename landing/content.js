// All copy and prices live here. Brand: Skyloom. Competitor prices checked 12 Dec 2026 (video credits included); Skyloom is software, and clips are billed to the user's own API account.
window.CONTENT = {
  brand: "Skyloom",
  features: [
    { title: "Batch AI video", text: "One idea per line, run the whole list in one go, with the cost shown up front and a budget cap.",
      bullets: ["Up to 500 ideas per batch", "Kling, Wan and Gemini Omni", "Cost estimate first, budget cap stops on time"], media: "Sample video" },
    { title: "Clips from 3 to 15 seconds, vertical or horizontal", text: "Short, high quality clips for a steady stream of short form content, run as one batch.",
      bullets: ["Clips from 3 to 15 seconds", "Vertical 9:16 or horizontal 16:9", "Up to 1080p"], media: "Sample video" },
    { title: "Batch image generation", text: "One prompt per line, run the whole list in one go.",
      bullets: ["1K and 2K resolution", "The whole batch in one run", "Every image saved with its original prompt"], media: "Sample image" },
    { title: "Automatic retries and fallback", text: "One failed clip does not stop the batch: temporary errors are retried, and the provider switches when needed.",
      bullets: ["Automatic retry on temporary errors", "Automatic provider switch on failure", "One failed clip does not stop the batch"],
      queue: [["Ocean waves at sunset", "Rendering"], ["Product unboxing, top down", "Downloading"], ["Mountain sunrise, mist clearing", "Rendering"], ["Old town at night", "✓ Done"]] }
  ],
  usecases: [
    { title: "Product videos", text: "Build many variants for each product to test ads, keeping the character and setting consistent.",
      bullets: ["Many variants for testing", "One idea per clip, easy to compare", "Scale up video volume with ease"], media: "Vertical video 9:16" },
    { title: "Scripted videos", text: "Turn a script into a list of ideas, one scene per clip, and run the whole list in one go.",
      bullets: ["One scene per clip", "Sound with Gemini Omni, upscaled to 1080p", "Batch history saved with the original prompts"], media: "Vertical video 9:16" },
    { title: "Short form social content", text: "Drop your list of ideas into the queue and let the software run them in parallel, even overnight.",
      bullets: ["The whole list in one run", "Automatic retries, the batch never stalls", "Library keeps the original prompts so winners are easy to clone"], media: "Vertical video 9:16" }
  ],
  // ti: bar ratio (0 to 100) by monthly price. Competitor prices checked 12 Dec 2026, video credits included.
  compare: [
    { name: "Runway Pro", price: "913,000 VND/month", note: "2,250 credits", ti: 100 },
    { name: "Kling Pro", price: "849,000 VND/month", note: "3,000 credits, expiring monthly", ti: 93 },
    { name: "Skyloom", price: "299,000 VND/month", note: "Software only; clips billed to your own API account at cost (about 6.3k VND per Lite clip), no markup, no expiring credits", ti: 33, chinh: true }
  ],
  compareNote: "Competitor prices checked 12 Dec 2026 and include video generation credits. Skyloom is software: clips are billed to your own API account at cost, with no markup and no expiring credits.",
  models: {
    a: { label: "Model A", desc: "Best looking results, 8 second clips with sound, 1080p downloads." },
    b: { label: "Model B", desc: "Fast and light, steady output of hundreds of clips a day." }
  },
  // Price by billing period (thousand VND per month).
  periods: [
    { id: 1, label: "1 month", off: "" },
    { id: 6, label: "6 months", off: "-20%" },
    { id: 12, label: "1 year", off: "-33%" }
  ],
  plans: [
    { id: "pro", name: "Pro", price: { 1: 299, 6: 239, 12: 199 },
      note: "About 20 finished clips a month at typical settings. API cost shown per run.",
      bullets: [[1, "Up to 500 ideas per batch"], [1, "Downloads with no watermark"], [1, "Cost estimate first, budget cap"], [1, "Updates while your plan is active"], [1, "Upscale video to 1080p"], [0, "Trend video analysis tools"]] },
    { id: "unlimited", name: "Unlimited", hot: true, price: { 1: 499, 6: 399, 12: 329 },
      note: "For daily batches. API cost shown per run, always.",
      bullets: [[1, "Unlimited batches"], [1, "Everything in Pro"], [1, "Trend video analysis tools"], [1, "Batch image generation"], [1, "Priority support"], [1, "Feature requests welcome"]] }
  ],
  comboOff: "20%",
  footer: {
    cols: [
      ["Product", [["Demo", "#tinh-nang"], ["Details", "#"], ["Pricing", "#bang-gia"], ["Download", "#"]]],
      ["Support", [["FAQ", "#"], ["Setup guide", "#"], ["System requirements", "#"], ["Contact", "#"]]],
      ["Account", [["Sign in", "#"], ["Sign up", "#"], ["Forgot password", "#"]]]
    ],
    legal: "An automation tool that operates on the user's own accounts with AI services. Users are responsible for complying with each service's terms.",
    company: "[Company name] · [Tax ID] · [Address] · [Phone] · [Email]"
  }
};
