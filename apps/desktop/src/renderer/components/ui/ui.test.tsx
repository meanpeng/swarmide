import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { cn } from '@/lib/utils';
import {
  Badge,
  Button,
  Input,
  Textarea,
  Dialog,
  DialogTrigger,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  Sheet,
  SheetTrigger,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
  Tabs,
  TabsList,
  TabsTrigger,
  TabsContent,
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  TooltipProvider,
  Tooltip,
  TooltipTrigger,
  TooltipContent,
} from './index';

describe('components/ui primitives', () => {
  it('renders Button, Input, Textarea, Badge, Tabs & Tooltip with semantic tokens', async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    expect(cn('text-ui', 'text-foreground')).toBe('text-ui text-foreground');
    expect(cn('text-ui', 'text-sm')).toBe('text-sm');

    render(
      <TooltipProvider delayDuration={0}>
        <Button variant="outline" size="sm" onClick={onClick}>
          提交
        </Button>
        <Button asChild>
          <a href="#details">详情链接</a>
        </Button>
        <Input aria-label="默认输入" />
        <Textarea aria-label="默认文本域" />
        <Badge variant="destructive">错误</Badge>
        <Badge variant="warning">警告</Badge>
        <Badge variant="success">通过</Badge>
        <Badge variant="info">信息</Badge>
        <Tabs defaultValue="overview">
          <TabsList>
            <TabsTrigger value="overview">概览</TabsTrigger>
            <TabsTrigger value="logs">日志</TabsTrigger>
          </TabsList>
          <TabsContent value="overview">概览内容</TabsContent>
          <TabsContent value="logs">日志内容</TabsContent>
        </Tabs>
        <Tooltip defaultOpen>
          <TooltipTrigger asChild>
            <Button>悬停按钮</Button>
          </TooltipTrigger>
          <TooltipContent>快捷键 ⌘K</TooltipContent>
        </Tooltip>
      </TooltipProvider>,
    );

    expect(screen.getByRole('tooltip')).toHaveTextContent('快捷键 ⌘K');
    const btn = screen.getByRole('button', { name: '提交' });
    expect(btn).toHaveAttribute('data-variant', 'outline');
    await user.click(btn);
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('link', { name: '详情链接' })).toHaveAttribute('href', '#details');
    expect(screen.getByLabelText('默认输入')).toHaveClass('text-ui', 'text-foreground');
    expect(screen.getByText('错误')).toHaveClass('text-destructive-subtle-foreground');
    expect(screen.getByText('通过')).toHaveClass('text-success-subtle-foreground');

    await user.click(screen.getByRole('tab', { name: '日志' }));
    expect(screen.getByText('日志内容')).toBeInTheDocument();
    expect(screen.getByRole('tabpanel')).toHaveClass('focus-visible:ring-2');
  });

  it('opens/closes Dialog, Sheet, and triggers DropdownMenu action', async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(
      <>
        <Dialog>
          <DialogTrigger asChild>
            <Button>打开弹窗</Button>
          </DialogTrigger>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>确认操作</DialogTitle>
              <DialogDescription>说明</DialogDescription>
            </DialogHeader>
          </DialogContent>
        </Dialog>
        <Sheet>
          <SheetTrigger asChild>
            <Button>打开抽屉</Button>
          </SheetTrigger>
          <SheetContent side="right">
            <SheetHeader>
              <SheetTitle>岗位诊断</SheetTitle>
              <SheetDescription>配置</SheetDescription>
            </SheetHeader>
          </SheetContent>
        </Sheet>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button>更多操作</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem onSelect={onSelect}>导出报告</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </>,
    );

    await user.click(screen.getByRole('button', { name: '打开弹窗' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('确认操作');
    await user.click(screen.getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: '打开抽屉' }));
    expect(screen.getByRole('dialog')).toHaveAttribute('data-side', 'right');
    await user.click(screen.getByRole('button', { name: '关闭' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    await user.click(screen.getByRole('button', { name: '更多操作' }));
    await user.click(await screen.findByRole('menuitem', { name: '导出报告' }));
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it('opens DropdownMenu on a mouse click that arrives without pointerdown (stuck mouse button state)', async () => {
    const onOpenChange = vi.fn();
    render(
      <>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button>非受控菜单</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>项目A</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <DropdownMenu open={false} onOpenChange={onOpenChange}>
          <DropdownMenuTrigger asChild>
            <Button>受控菜单</Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>项目B</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </>,
    );

    const trigger = screen.getByRole('button', { name: '非受控菜单' });
    fireEvent.mouseDown(trigger, { button: 0, buttons: 9 });
    fireEvent.mouseUp(trigger, { button: 0, buttons: 8 });
    fireEvent.click(trigger, { button: 0, detail: 1 });
    expect(await screen.findByRole('menuitem', { name: '项目A' })).toBeInTheDocument();
    expect(trigger).toHaveAttribute('data-state', 'open');

    fireEvent.click(screen.getByRole('button', { name: '受控菜单', hidden: true }), { button: 0, detail: 1 });
    expect(onOpenChange).toHaveBeenCalledWith(true);
  });
});
