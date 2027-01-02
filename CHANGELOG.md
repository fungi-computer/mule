# @fungi.computer/mule

## 0.7.4

### Patch Changes

- Updated dependencies
  - @fungi.computer/cairn@0.1.4

## 0.7.3

### Patch Changes

- Changes since 0.7.2:

  - fix(shiitake): read capacity waits before writer rollout

## 0.7.2

### Patch Changes

- Changes since 0.7.1:

  - fix(hub): keep paid supplier error text inside Fungi

## 0.7.1

### Patch Changes

- Changes since 0.7.0:

  - fix(agents): retain refused-picture recovery across runtime and chat
    boundaries
  - fix(agents): let a chat go on after a provider refuses a picture

## 0.7.0

### Minor Changes

- Changes since 0.6.0:

  - fix(hub): plain words for failures and styled pages where a person lands
  - fix(shiitake): say a run kept restarting when restarts used up its model
    retries
  - fix(agents): let go of a long run's older pictures in an isolate
  - fix(agents): bound the picture bytes a session read loads
  - fix(mule): name the Model keys page when a provider rejects a key
  - fix(settings): name settings pages as the sidebar does
  - feat(spore): show what is left of a subscription in /usage

### Patch Changes

- Updated dependencies
  - @fungi.computer/cairn@0.1.3

## 0.6.0

### Minor Changes

- Changes since 0.5.0:

  - fix(mule): name every type that Send now shows to its callers
  - fix(tui): keep the command list still while a person types
  - fix(mule): do not count a refused credit wait as a failure of the model
  - fix(shiitake): keep a wait for credit apart from a failed model attempt
  - fix(agents): never wait for a command while a message is in hand
  - fix(agents): answer a person while a command outlasts a failed answer
  - feat(agents): send a waiting message now
  - feat(agents): let a running call go on while a message is read

## 0.5.0

### Minor Changes

- Changes since 0.4.15:

  - fix(mule): write the model call limits as plain numbers
  - fix(mule): keep the model call limits out of browser bundles
  - fix(mule): keep a part's indentation after a line break
  - fix(mule): let a cut answer go on from its last space
  - fix(mule): count a cut answer with the array methods this target has
  - fix(shiitake): end a cut answer at the model's longest answer
  - fix(mule): end a cut answer in time and hand it over whole
  - feat(hub): fit a model answer into the credit a Team has
  - fix(agents): let skills, loops, connectors and long model calls run on
    credit

## 0.4.15

### Patch Changes

- Changes since 0.4.14:

  - fix(agents): give up quickly on a broken picture
  - fix(agents): keep pictures an Agent has not seen yet
  - fix(agents): let an Agent look at as many images as it needs
  - fix(models): list claude opus 5.6 and sonnet 5.6
  - fix(truffle): say why Fungi refused a turn, and on which day a limit resets
  - fix(mule): recognise a used-up ChatGPT subscription inside the answer

## 0.4.14

### Patch Changes

- Changes since 0.4.13:

  - fix(ai): remove retired media count refusals
  - fix(hub): remove hosted ai call-count admission

## 0.4.13

### Patch Changes

- Changes since 0.4.12:

  - fix: distinguish team ai capacity from supplier failures
  - fix(session-wire): record whose words a failed reply holds

## 0.4.12

### Patch Changes

- Changes since 0.4.11:

  - fix(inference): stop paying twice for a cut-off answer and shorten long
    chats

## 0.4.11

### Patch Changes

- Changes since 0.4.10:

  - fix(tooling): pack each package once for every stranger proof

- Updated dependencies
  - @fungi.computer/cairn@0.1.2

## 0.4.10

### Patch Changes

- Changes since 0.4.9:

  - fix(mule): generate the packed stream adapter inventory
  - perf(mule): narrow the lazy Pi stream adapter
  - fix(mule): release the pi-ai 1.10 provider update

## 0.4.9

### Patch Changes

- Changes since 0.4.8:

  - fix(oyster): explain a rejected model key in chat

## 0.4.8

### Patch Changes

- Changes since 0.4.7:

  - fix(packages): resync Mule and Knapsack packed-file inventories after the
    failure entry
  - fix(parakeet): keep provider runtime out of browser failure displays

## 0.4.7

### Patch Changes

- Changes since 0.4.6:

  - fix(parakeet): say a model failure once, in plain words

## 0.4.6

### Patch Changes

- Changes since 0.4.5:

  - fix(agents): settle interrupted turns and show progress

## 0.4.5

### Patch Changes

- Changes since 0.4.4:

  - fix(oyster): preserve admitted model choices and explain retirement
  - fix(oyster): recover agent runs from retired models

## 0.4.4

### Patch Changes

- Changes since 0.4.3:

  - fix(agent): name the model provider's real failure cause

## 0.4.3

### Patch Changes

- Changes since 0.4.2:

  - fix(grove): offer Add credit when a chat is refused for credit

## 0.4.2

### Patch Changes

- Changes since 0.4.1:

  - perf(mule): keep one deadline monitor per model attempt

## 0.4.1

### Patch Changes

- Updated dependencies
  - @fungi.computer/cairn@0.1.1

## 0.4.0

### Minor Changes

- Changes since 0.3.1:

  - fix(mule): keep the interrupted text when host recovery fails
  - feat(mule): let the host say what became of a tool call a restart
    interrupted

## 0.3.1

### Patch Changes

- Changes since 0.3.0:

  - fix(mule): ship the assistant text export to npm

## 0.3.0

### Minor Changes

- Changes since 0.2.7:

  - feat(shiitake): scrub Vault values at every Session choke point

## 0.2.7

### Patch Changes

- Changes since 0.2.6:

  - fix(shiitake): persist interrupted results for dangling tool calls

## 0.2.6

### Patch Changes

- Changes since 0.2.5:

  - fix(mule): measure model-attempt limits on a monotonic clock

## 0.2.5

### Patch Changes

- Changes since 0.2.4:

  - fix(shiitake): store Pi 1.5.2 replies that mark estimated cost

## 0.2.4

### Patch Changes

- Changes since 0.2.3:

  - fix(mule): keep Promise failure declarations framework-free
  - fix(mule): count only observed whole-attempt timeouts
  - fix(mule): repair history before host provider overrides
  - fix(mule): repair interrupted history and bound repeated attempt timeouts
  - fix: isolate pre-train fixtures and correct Hub phone targets
  - fix(agents): explain typed quota limits without retry advice
  - fix(mule): classify a ChatGPT usage limit that arrives as a parsed error
    event
  - fix(watchdog): roll back a commit SQLite refuses as busy
  - fix: follow Pi 1.5 where it changed

## 0.2.3

### Patch Changes

- Changes since 0.2.2:

  - fix(mule): resend a restart-interrupted request without provider backoff
  - fix(durability): preserve retry decisions and drain ownership across restart

## 0.2.2

### Patch Changes

- Changes since 0.2.1:

  - fix(mule): respect explicit status before server error fallback
  - fix(mule): classify observed provider failures for retry

## 0.2.1

### Patch Changes

- Changes since 0.2.0:

  - fix(mule): share typed retry decisions across model consumers
  - fix(mule): retain actual Anthropic stream overloads and API reset timing
  - fix(mule): carry provider retry timing through the owned jittered schedule
  - fix(mule): classify bounded provider limit and overload facts

## 0.2.0

### Minor Changes

- Changes since 0.1.1:

  - fix: isolate provider prose to recorded failed turns
  - refactor(mule)!: keep model stream limits internal
  - fix: bound hung model attempts and retain failed partials

## 0.1.1

### Patch Changes

- Changes since 0.1.0:

  - fix(mule): own provider data types at the Pi boundary

## 0.1.0

### Minor Changes

- Changes since 0.0.2:

  - feat(stranger): typecheck each public entry in its own environment
  - fix(mule): expect provider-status in the stranger tarball inventory
  - feat(mule,shiitake,parakeet)!: separate tool data from model values
  - fix(mule): report provider error-copy cancellation failures
  - feat(mule): freeze typed retry core and model-owner adapters
  - fix(mule): capture finite typed retry policy per turn
  - chore: checkpoint 8FI before landed Slice 8C join
  - feat(mule): observe provider usage limits through parsed events
  - fix(mule): qualify retry contract declarations and bundle boundaries
  - refactor(mule): require typed retry contracts across model owners
  - feat(shiitake): run on pi-ai 1.3.0

### Patch Changes

- Updated dependencies
  - @fungi.computer/cairn@0.1.0

## 0.0.2

### Patch Changes

- Changes since 0.0.1:

  - perf(oyster): defer heavy SDKs out of Worker startup

## 0.0.1

### Patch Changes

- Inaugural public release of @fungi.computer/mule.
- Updated dependencies
  - @fungi.computer/cairn@0.0.1
