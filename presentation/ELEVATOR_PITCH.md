# Cleanasaurus elevator pitch

Allow about one minute at 130 words per minute. Send the prefilled request when you reach the second paragraph.

> You’re about to start a new assignment, and your laptop is out of space. Last semester’s projects are taking up room, but which folders can you safely clear?
>
> Meet Cleanasaurus, a desktop cleaner for students who code. Tell it what you’re done with in plain English. It checks which build folders can be rebuilt and shows you a plan for approval. Here, I’m done with CS 3140 and the hackathon.
>
> On our poster’s test laptop, Cleanasaurus found 105 megabytes of rebuildable course folders and flagged the hackathon’s uncommitted work. CleanMyMac’s default selection included three projects the student never asked to clean. When the course folders were only five days old, Cleanasaurus still surfaced both for review.
>
> With Cleanasaurus, you tell it what you’re done with, and you decide what goes.

## Run the poster demo

1. From `app`, run `npm ci` once and then `npm start`. Before the pitch, click **▶ TOUR** and choose **Benchmark: class ended 60 days ago**. A separate window opens an isolated practice laptop with the poster’s request already in the composer.
2. Press **Send**. Point out the two preselected CS 3140 build folders, about 105 MB together, and the warning about uncommitted changes in `hoohacks-2026`. The other four projects stay out of the cleanup plan. Click **Approve** to clear the selected build folders if you want to show the result.
3. For the five-day comparison, click **▶ TOUR**, choose **Benchmark: class ended 5 days ago**, and press **Send** in the new window. Point out that both course folders are offered with their boxes unchecked. Tick both, then approve to show that the student can explicitly include recent work.

The live demo runs Cleanasaurus’s offline planner on the same fixture as [the benchmark script](../app/scripts/benchmark.js). For the competitor comparison, refer to the [poster](poster/poster.html) and the [recorded CleanMyMac CLI run](../validation/BENCHMARK_RUN.txt). CleanMyMac’s two lists were captured before confirmation. It preselected 105 MB of the requested course build folders at 60 days and zero at five days. In both cases, its defaults included three unrequested projects and three projects that could not be rebuilt. The purge-all row on the poster is a modeled baseline.
