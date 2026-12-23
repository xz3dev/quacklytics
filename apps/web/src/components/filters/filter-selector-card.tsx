import { operator as operatorSchema } from "@quacklytics/contracts";
// src/components/filters/FilterSelectorCard.tsx
import { useEffect, useState } from "react";
import { Check, ChevronsUpDown } from "lucide-react";
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { Field, FieldFilter, Operator, operators } from "@/model/filters.ts";
import { usePropValues, useSchema } from "@/services/schemas.ts";
import { useProjectId } from "@/hooks/use-project-id.tsx";

interface Props {
  initialFilter?: FieldFilter;
  onSave: (filter: FieldFilter) => void;
  onDiscard: () => void;
}

export function FilterSelectorCard({
  initialFilter,
  onSave,
  onDiscard,
}: Props) {
  const [currentField, setCurrentField] = useState<Field | null>(null);
  const [currentOperator, setCurrentOperator] = useState<Operator>("=");
  const [currentValue, setCurrentValue] = useState<string>("");
  const [openField, setOpenField] = useState(false);
  const [openValue, setOpenValue] = useState(false);

  const project = useProjectId();
  const schema = useSchema(project);

  useEffect(() => {
    if (initialFilter) {
      setCurrentField(initialFilter.field);
      setCurrentOperator(initialFilter.operator);
      setCurrentValue(initialFilter.value.toString());
    }
  }, [initialFilter]);

  const availableFields = [
    { name: "event_type", type: "string" },
    ...(schema.data?.uniqueProperties ?? []),
  ] satisfies Field[];
  const eventTypes = Object.keys(schema.data?.events ?? {});
  const fieldId = schema.data?.uniqueProperties.find(
    (field) => field.name === currentField?.name && currentField.isProperty,
  )?.id;
  const propValuesQuery = usePropValues(
    project,
    fieldId ?? 0,
    fieldId !== undefined,
    "project",
  );

  const propertyValues: string[] = propValuesQuery.data ?? [];

  const handleSave = () => {
    if (currentField && currentValue) {
      onSave({
        field: currentField,
        operator: currentOperator,
        value: currentValue,
      });
    }
  };

  return (
    <Card className="w-full max-w-md border-0 shadow-none">
      <CardHeader>
        <CardTitle>{initialFilter ? "Edit Filter" : "Add Filter"}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {schema.error && (
          <div role="alert" className="text-sm text-destructive">
            Could not load fields.
            <Button variant="link" onClick={() => void schema.refetch()}>
              Try again
            </Button>
          </div>
        )}
        {/* Field Selector */}
        <div className="space-y-2">
          <label className="text-sm font-medium">Field</label>
          <Popover open={openField} onOpenChange={setOpenField}>
            <PopoverTrigger asChild>
              <Button
                variant="outline"
                role="combobox"
                aria-label="Filter field"
                aria-expanded={openField}
                className="w-full justify-between"
              >
                {currentField ? (
                  <>
                    {currentField.name}
                    <span className="ml-2 text-xs text-muted-foreground">
                      {currentField.type}
                    </span>
                  </>
                ) : (
                  "Select field..."
                )}
                <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
              </Button>
            </PopoverTrigger>
            {availableFields.length > 0 && (
              <PopoverContent className="p-0">
                <Command>
                  <CommandInput placeholder="Search field..." />
                  <CommandEmpty>
                    {schema.isPlaceholderData
                      ? "Loading fields..."
                      : "No field found."}
                  </CommandEmpty>
                  <CommandList>
                    {availableFields.map((field) => (
                      <CommandItem
                        key={field.name}
                        value={`${field.name} ${field.type}`}
                        onSelect={() => {
                          setCurrentField(field);
                          setCurrentValue("");
                          setOpenField(false);
                        }}
                      >
                        <Check
                          className={`mr-2 h-4 w-4 ${
                            currentField?.name === field.name
                              ? "opacity-100"
                              : "opacity-0"
                          }`}
                        />
                        {field.name}
                        <span className="ml-2 text-xs text-muted-foreground">
                          {field.type}
                        </span>
                      </CommandItem>
                    ))}
                  </CommandList>
                </Command>
              </PopoverContent>
            )}
          </Popover>
        </div>

        {/* Operator Selector */}
        <div className="space-y-2">
          <label className="text-sm font-medium">Operator</label>
          <Select
            value={currentOperator}
            onValueChange={(value) =>
              setCurrentOperator(operatorSchema.parse(value))
            }
          >
            <SelectTrigger className="w-full" aria-label="Filter operator">
              <SelectValue placeholder="Select operator" />
            </SelectTrigger>
            <SelectContent>
              {operators.map((op) => (
                <SelectItem key={op} value={op}>
                  {op}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        {/* Value Selector */}
        <div className="space-y-2">
          <label className="text-sm font-medium">Value</label>
          <Popover open={openValue} onOpenChange={setOpenValue}>
            <PopoverTrigger asChild>
              <Button
                variant="outline"
                role="combobox"
                aria-label="Filter value"
                aria-expanded={openValue}
                disabled={!currentField}
                className="w-full justify-between"
              >
                {currentValue || "Enter value..."}
                <ChevronsUpDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
              </Button>
            </PopoverTrigger>
            <PopoverContent className="p-0">
              <Command>
                <CommandInput
                  placeholder="Enter value"
                  value={currentValue}
                  onValueChange={setCurrentValue}
                />
                <CommandEmpty>No suggestion found.</CommandEmpty>
                <CommandList className="max-h-[300px] overflow-y-auto">
                  {currentValue &&
                    !(
                      currentField?.name === "event_type"
                        ? eventTypes
                        : propertyValues
                    ).includes(currentValue) && (
                      <CommandItem
                        value={currentValue}
                        onSelect={() => setOpenValue(false)}
                      >
                        Use “{currentValue}”
                      </CommandItem>
                    )}
                  {currentField?.name === "event_type"
                    ? eventTypes.map((type) => (
                        <CommandItem
                          key={type}
                          value={type}
                          onSelect={() => {
                            setCurrentValue(type);
                            setOpenValue(false);
                          }}
                        >
                          <Check
                            className={`mr-2 h-4 w-4 ${
                              currentValue === type
                                ? "opacity-100"
                                : "opacity-0"
                            }`}
                          />
                          {type}
                        </CommandItem>
                      ))
                    : propertyValues?.map((val) => (
                        <CommandItem
                          key={val}
                          value={val}
                          onSelect={() => {
                            setCurrentValue(val);
                            setOpenValue(false);
                          }}
                        >
                          <Check
                            className={`mr-2 h-4 w-4 ${
                              currentValue === val ? "opacity-100" : "opacity-0"
                            }`}
                          />
                          {val}
                        </CommandItem>
                      ))}
                </CommandList>
              </Command>
            </PopoverContent>
          </Popover>
          {currentOperator === "IN" && (
            <p className="text-xs text-muted-foreground">
              Separate values with commas.
            </p>
          )}
          {currentOperator === "LIKE" && (
            <p className="text-xs text-muted-foreground">
              Use % to match any text.
            </p>
          )}
          {propValuesQuery.error && (
            <p role="alert" className="text-xs text-destructive">
              Could not load suggestions. You can still enter a value.
            </p>
          )}
        </div>
      </CardContent>
      <CardFooter className="flex justify-end space-x-2">
        <Button variant="outline" onClick={onDiscard}>
          {initialFilter ? "Cancel" : "Discard"}
        </Button>
        <Button onClick={handleSave} disabled={!currentField || !currentValue}>
          {initialFilter ? "Update" : "Create"}
        </Button>
      </CardFooter>
    </Card>
  );
}
