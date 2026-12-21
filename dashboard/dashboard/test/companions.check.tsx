import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { ComputerCompanions } from "../live/companions";

it("pairs, removes the code on redemption, and requires confirmation before unpairing", async () => {
  const user = userEvent.setup();
  const row = { name: "Omarchy", id: "abc", online: true, inventory: { servers: 2, tools: 6, failed: 1 } };
  const api = {
    list: vi.fn().mockResolvedValue({devices:[],pinConfigured:false}), setPin: vi.fn(), setActionPin: vi.fn(),
    pair: vi.fn().mockResolvedValue({ code: "private-code", ttlMs: 300000 }),
    cancel: vi.fn(), revoke: vi.fn(),
  };
  render(<ComputerCompanions api={api} />);
  await user.click(screen.getByText("Manage computers"));
  await user.type(screen.getByLabelText("Computer name"), row.name);
  await user.click(screen.getByText("Create pairing code"));
  expect(api.pair).toHaveBeenCalledWith(row.name);
  expect(await screen.findByText("private-code")).toBeVisible();
  api.list.mockResolvedValue({devices:[row],pinConfigured:false});
  expect(await screen.findByText(/6 tools/, {}, { timeout: 4000 })).toBeVisible();
  expect(screen.queryByText("private-code")).toBeNull();
  await user.click(screen.getByText("Unpair"));
  expect(api.revoke).not.toHaveBeenCalled();
  await user.click(screen.getByText("Confirm unpairing"));
  expect(api.revoke).toHaveBeenCalledWith(row.id);
});

it("offers only explicit no-PIN actions before a household PIN is set", async () => {
  const { ActionPicker } = await import("../src/components/computer-companions");
  const actions = [{id:"one",label:"Read sample",requirePin:false},{id:"two",label:"Protected"}];
  const row = {name:"Desk", id:"desk", online:true, inventory:{servers:1, tools:2, failed:0, actions}};
  const api = {
    list: vi.fn().mockResolvedValue({devices:[row],pinConfigured:false}), setPin:vi.fn(), setActionPin:vi.fn(),
    pair:vi.fn(), cancel:vi.fn(), revoke:vi.fn(),
  };
  const onChange = vi.fn();
  const user = userEvent.setup();
  render(<ActionPicker api={api} selected={[]} onChange={onChange}/>);
  await user.click(screen.getByRole("button",{name:/Computer actions/}));
  const sample = await screen.findByRole("checkbox",{name:/Read sample.*No PIN/});
  expect(screen.getByRole("checkbox",{name:/Protected.*PIN required/})).toBeDisabled();
  await user.click(sample);
  expect(onChange).toHaveBeenCalledWith(["desk.one"]);
});

it("sets and clears an action's own PIN by reference only, once the household PIN is set", async () => {
  const action = "a".repeat(32);
  const device = "d".repeat(32);
  const row = (hasOwnPin: boolean) => ({name:"Desk", id:device, online:true, inventory:{servers:1, tools:1, failed:0,
    actions:[{id:action,label:"Open garage",requirePin:true,hasOwnPin},{id:"b".repeat(32),label:"Read sample",requirePin:false}]}});
  const api = {
    list: vi.fn().mockResolvedValue({devices:[row(false)],pinConfigured:true}), setPin:vi.fn(), setActionPin:vi.fn().mockResolvedValue(undefined),
    pair:vi.fn(), cancel:vi.fn(), revoke:vi.fn(),
  };
  const user = userEvent.setup();
  render(<ComputerCompanions api={api} />);
  await user.click(screen.getByText("Manage computers"));
  await user.click(await screen.findByRole("button", {name:"Set own PIN for Open garage"}));
  expect(screen.queryByRole("button", {name:/own PIN for Read sample/})).toBeNull();
  await user.type(screen.getByLabelText("5-digit PIN for Open garage"), "24680");
  await user.type(screen.getByLabelText("Repeat PIN for Open garage"), "24680");
  api.list.mockResolvedValue({devices:[row(true)],pinConfigured:true});
  await user.click(screen.getByRole("button", {name:"Save PIN"}));
  expect(api.setActionPin).toHaveBeenCalledWith(device + "." + action, "24680");
  const clear = await screen.findByRole("button", {name:"Use household PIN for Open garage"});
  expect(screen.getByText("Own PIN")).toBeVisible();
  api.list.mockResolvedValue({devices:[row(false)],pinConfigured:true});
  await user.click(clear);
  expect(api.setActionPin).toHaveBeenLastCalledWith(device + "." + action, null);
  expect(await screen.findByRole("button", {name:"Set own PIN for Open garage"})).toBeVisible();
  expect(screen.queryByText("Own PIN")).toBeNull();
});

it("offers no own-PIN control before the household PIN is set", async () => {
  const row = {name:"Desk", id:"desk", online:true, inventory:{servers:1, tools:1, failed:0, actions:[{id:"one",label:"Open garage"}]}};
  const api = {
    list: vi.fn().mockResolvedValue({devices:[row],pinConfigured:false}), setPin:vi.fn(), setActionPin:vi.fn(),
    pair:vi.fn(), cancel:vi.fn(), revoke:vi.fn(),
  };
  render(<ComputerCompanions api={api} />);
  await userEvent.setup().click(screen.getByText("Manage computers"));
  expect(await screen.findByText("Open garage")).toBeVisible();
  expect(screen.queryByRole("button", {name:/own PIN/})).toBeNull();
});

it("explains rejected PIN changes without displaying submitted digits", async () => {
  const { WorkerHttpAdapter } = await import("../live/http-adapter");
  const user = userEvent.setup();
  const api = new WorkerHttpAdapter({fetchImpl: async (_url, init) => {
    if (init?.method === "POST") return Response.json({error:"invalid_pin"}, {status:400});
    const inventory = {servers:1, tools:1, failed:0, actions:[{id:"one", label:"Open garage", requirePin:true}]};
    return Response.json({devices:[{id:"desk", name:"Desk", online:true, inventory}], pinConfigured:true});
  }}).companions;
  render(<ComputerCompanions api={api} />);
  await user.click(screen.getByText("Manage computers"));
  await user.click(await screen.findByRole("button", {name:"Change PIN"}));
  await user.type(screen.getByLabelText("5-digit PIN"), "24680");
  await user.type(screen.getByLabelText("Repeat PIN"), "24680");
  await user.click(screen.getByRole("button", {name:"Save PIN"}));
  expect(await screen.findByText(/different from all action PINs/)).toBeVisible();
  expect(screen.getByLabelText("5-digit PIN")).toHaveValue("");
  await user.click(screen.getByRole("button", {name:"Set own PIN for Open garage"}));
  await user.type(screen.getByLabelText("5-digit PIN for Open garage"), "13579");
  await user.type(screen.getByLabelText("Repeat PIN for Open garage"), "13579");
  await user.click(screen.getAllByRole("button", {name:"Save PIN"}).find(button => !button.hasAttribute("disabled"))!);
  expect(await screen.findByText(/five-digit PIN different from the household PIN/)).toBeVisible();
  expect(document.body.textContent).not.toMatch(/24680|13579/);
});
